/**
 * Pure ISOBMFF / AV1 bitstream helper that restores the missing
 * `OBU_SEQUENCE_HEADER` (`configOBUs`) inside `moov/.../av01/av1C` boxes
 * produced by `mediabunny` (`Mp4OutputFormat({ fastStart: false })`).
 *
 * Background:
 * `mediabunny` v1.65.2 writes only the 4-byte `AV1CodecConfigurationRecord`
 * header into `av1C` and omits `configOBUs`, causing Apple VideoToolbox /
 * AVFoundation (macOS QuickTime, Finder, iOS) to reject playback with `-12911`.
 * Patching `configOBUs` into the trailing `moov` box (after `mdat`) preserves
 * every `stco`/`co64` chunk offset and requires zero media re-copying.
 */

const OBU_TYPE_SEQUENCE_HEADER = 1;
const MAX_SEQUENCE_HEADER_OBU_BYTES = 4096;
const VISUAL_SAMPLE_ENTRY_FIXED_BYTES = 78;
const STSD_FULLBOX_FIXED_BYTES = 8; // version/flags (4) + entry_count (4)
const AV1C_MARKER_VERSION_BYTE = 0x81; // marker=1 (0x80) | version=1 (0x01)

function toUint8Array(input) {
  if (!input) return null;
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

/**
 * Returns true when a codec identifier refers to AV1 (`"av1"` or `"av01.*"`).
 */
export function isAv1VideoCodec(codec) {
  if (typeof codec !== "string") return false;
  const lower = codec.trim().toLowerCase();
  return lower === "av1" || lower.startsWith("av01");
}

function readUnsignedLeb128(bytes, offset, end) {
  let value = 0;
  let multiplier = 1;
  const limit = Math.min(end, offset + 8);
  for (let pos = offset; pos < limit; pos++) {
    const byte = bytes[pos];
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      if (!Number.isSafeInteger(value) || value > 0xffffffff) {
        return null;
      }
      return { value, nextOffset: pos + 1 };
    }
    multiplier *= 128;
  }
  return null;
}

/**
 * Extracts the first valid `OBU_SEQUENCE_HEADER` (`obu_type === 1`, with
 * `obu_has_size_field === 1`) from an AV1 encoded packet payload, cleanly
 * skipping any leading OBUs such as `0x12 0x00` Temporal Delimiter, metadata,
 * or padding OBUs.
 *
 * Returns an independent `Uint8Array` copy of the complete OBU (header +
 * optional extension + LEB128 size + payload), or `null` if none is present.
 */
export function extractAv1SequenceHeaderObu(packetData) {
  const bytes = toUint8Array(packetData);
  if (!bytes || bytes.byteLength < 3) return null;

  let pos = 0;
  const len = bytes.byteLength;
  while (pos < len) {
    const obuStart = pos;
    const header = bytes[pos++];
    // AV1 spec: obu_forbidden_bit (MSB) MUST be 0
    if ((header & 0x80) !== 0) {
      return null;
    }
    const obuType = (header >> 3) & 0x0f;
    const hasExtension = (header & 0x04) !== 0;
    const hasSizeField = (header & 0x02) !== 0;

    if (hasExtension) {
      if (pos >= len) return null;
      pos += 1;
    }

    // ISOBMFF `av1C` `configOBUs` and AV1 MP4/WebM samples require `obu_has_size_field === 1`.
    if (!hasSizeField) {
      return null;
    }

    const leb = readUnsignedLeb128(bytes, pos, len);
    if (!leb) return null;

    const payloadSize = leb.value;
    const obuEnd = leb.nextOffset + payloadSize;
    if (obuEnd > len) {
      return null;
    }

    if (obuType === OBU_TYPE_SEQUENCE_HEADER) {
      const obuLen = obuEnd - obuStart;
      if (payloadSize <= 0 || obuLen > MAX_SEQUENCE_HEADER_OBU_BYTES) {
        return null;
      }
      return bytes.slice(obuStart, obuEnd);
    }

    pos = obuEnd;
  }

  return null;
}

/**
 * Fallback extractor for an `AV1CodecConfigurationRecord` (`av1C` payload,
 * e.g. `decoderConfig.description`) that already carries trailing `configOBUs`.
 */
export function extractAv1SequenceHeaderFromAv1C(av1cPayload) {
  const bytes = toUint8Array(av1cPayload);
  if (
    !bytes ||
    bytes.byteLength <= 4 ||
    bytes[0] !== AV1C_MARKER_VERSION_BYTE
  ) {
    return null;
  }
  return extractAv1SequenceHeaderObu(bytes.subarray(4));
}

function readBoxHeader(bytes, view, offset, end) {
  if (offset + 8 > end) return null;
  const size32 = view.getUint32(offset, false);
  const type = String.fromCharCode(
    bytes[offset + 4],
    bytes[offset + 5],
    bytes[offset + 6],
    bytes[offset + 7],
  );

  if (size32 === 1) {
    if (offset + 16 > end) return null;
    const hi = view.getUint32(offset + 8, false);
    const lo = view.getUint32(offset + 12, false);
    const size = hi * 0x100000000 + lo;
    if (!Number.isSafeInteger(size) || size < 16 || offset + size > end) {
      return null;
    }
    return {
      start: offset,
      end: offset + size,
      size,
      headerSize: 16,
      largeSize: true,
      sizeZero: false,
      type,
    };
  }

  if (size32 === 0) {
    const size = end - offset;
    return {
      start: offset,
      end,
      size,
      headerSize: 8,
      largeSize: false,
      sizeZero: true,
      type,
    };
  }

  if (size32 < 8 || offset + size32 > end) {
    return null;
  }
  return {
    start: offset,
    end: offset + size32,
    size: size32,
    headerSize: 8,
    largeSize: false,
    sizeZero: false,
    type,
  };
}

function iterChildBoxes(bytes, view, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    const box = readBoxHeader(bytes, view, pos, end);
    if (!box || box.end <= pos) break;
    boxes.push(box);
    pos = box.end;
  }
  return boxes;
}

function findMinimalAv1CTargetInMoov(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const moov = readBoxHeader(bytes, view, 0, bytes.byteLength);
  if (!moov || moov.type !== "moov" || moov.end !== bytes.byteLength) {
    return null;
  }

  for (const trak of iterChildBoxes(
    bytes,
    view,
    moov.start + moov.headerSize,
    moov.end,
  )) {
    if (trak.type !== "trak") continue;
    for (const mdia of iterChildBoxes(
      bytes,
      view,
      trak.start + trak.headerSize,
      trak.end,
    )) {
      if (mdia.type !== "mdia") continue;
      for (const minf of iterChildBoxes(
        bytes,
        view,
        mdia.start + mdia.headerSize,
        mdia.end,
      )) {
        if (minf.type !== "minf") continue;
        for (const stbl of iterChildBoxes(
          bytes,
          view,
          minf.start + minf.headerSize,
          minf.end,
        )) {
          if (stbl.type !== "stbl") continue;
          for (const stsd of iterChildBoxes(
            bytes,
            view,
            stbl.start + stbl.headerSize,
            stbl.end,
          )) {
            if (stsd.type !== "stsd") continue;
            const entriesStart =
              stsd.start + stsd.headerSize + STSD_FULLBOX_FIXED_BYTES;
            if (entriesStart > stsd.end) continue;
            for (const entry of iterChildBoxes(
              bytes,
              view,
              entriesStart,
              stsd.end,
            )) {
              if (entry.type !== "av01") continue;
              const av01ChildrenStart =
                entry.start + entry.headerSize + VISUAL_SAMPLE_ENTRY_FIXED_BYTES;
              if (av01ChildrenStart > entry.end) continue;
              for (const child of iterChildBoxes(
                bytes,
                view,
                av01ChildrenStart,
                entry.end,
              )) {
                if (child.type !== "av1C") continue;
                const payloadStart = child.start + child.headerSize;
                const payloadLen = child.end - payloadStart;
                if (
                  payloadLen === 4 &&
                  bytes[payloadStart] === AV1C_MARKER_VERSION_BYTE
                ) {
                  return {
                    insertPos: child.end,
                    ancestors: [moov, trak, mdia, minf, stbl, stsd, entry, child],
                  };
                }
              }
            }
          }
        }
      }
    }
  }

  return null;
}

/**
 * Patches every minimal 4-byte `av1C` box inside a standalone `moov` box by
 * appending `seqHeaderObu` (`configOBUs`) and updating the box lengths of
 * `av1C` and its full ancestor chain (`av01/stsd/stbl/minf/mdia/trak/moov`).
 *
 * Returns the patched `moov` `Uint8Array`, or `null` if no 4-byte `av1C`
 * needed patching (e.g. non-AV1 track, already-populated `configOBUs`, or
 * invalid input).
 */
export function patchAv1ConfigInMoov(moovData, seqHeaderObu) {
  const moovBytes = toUint8Array(moovData);
  const validatedObu = extractAv1SequenceHeaderObu(seqHeaderObu);
  if (!moovBytes || !validatedObu) {
    return null;
  }

  const delta = validatedObu.byteLength;
  let current = moovBytes;
  let patchedAny = false;

  // Bounded loop supports even multi-AV1-track MP4s while guarding against loops.
  for (let pass = 0; pass < 8; pass++) {
    const target = findMinimalAv1CTargetInMoov(current);
    if (!target) break;

    for (const anc of target.ancestors) {
      if (!anc.sizeZero && !anc.largeSize && anc.size + delta > 0xffffffff) {
        return null;
      }
    }

    const next = new Uint8Array(current.byteLength + delta);
    next.set(current.subarray(0, target.insertPos), 0);
    next.set(validatedObu, target.insertPos);
    next.set(current.subarray(target.insertPos), target.insertPos + delta);

    const nextView = new DataView(next.buffer, next.byteOffset, next.byteLength);
    for (const anc of target.ancestors) {
      if (anc.sizeZero) continue;
      const newSize = anc.size + delta;
      if (anc.largeSize) {
        nextView.setUint32(anc.start + 8, Math.floor(newSize / 0x100000000), false);
        nextView.setUint32(anc.start + 12, newSize >>> 0, false);
      } else {
        nextView.setUint32(anc.start, newSize >>> 0, false);
      }
    }

    current = next;
    patchedAny = true;
  }

  return patchedAny ? current : null;
}

/**
 * Patches the trailing `moov` box of a complete MP4 buffer (produced with
 * `fastStart: false`, where `moov` is the final top-level box after `mdat`).
 *
 * Returns a new `Uint8Array` with `av1C` patched, or `null` if no patch was
 * needed or `moov` is not located at EOF.
 */
export function patchAv1ConfigInMp4Buffer(mp4Data, seqHeaderObu) {
  const bytes = toUint8Array(mp4Data);
  const validatedObu = extractAv1SequenceHeaderObu(seqHeaderObu);
  if (!bytes || bytes.byteLength < 16 || !validatedObu) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const topBoxes = iterChildBoxes(bytes, view, 0, bytes.byteLength);
  if (topBoxes.length === 0) return null;

  const lastBox = topBoxes[topBoxes.length - 1];
  if (lastBox.type !== "moov" || lastBox.end !== bytes.byteLength) {
    return null;
  }

  const patchedMoov = patchAv1ConfigInMoov(
    bytes.subarray(lastBox.start, lastBox.end),
    validatedObu,
  );
  if (!patchedMoov) return null;

  const out = new Uint8Array(lastBox.start + patchedMoov.byteLength);
  out.set(bytes.subarray(0, lastBox.start), 0);
  out.set(patchedMoov, lastBox.start);
  return out;
}

/**
 * Inspects all `av01/av1C` boxes inside an MP4 buffer (for diagnostics & tests).
 */
export function inspectAv1ConfigBoxesInMp4(mp4Data) {
  const bytes = toUint8Array(mp4Data);
  if (!bytes || bytes.byteLength < 16) return [];

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = [];
  for (const top of iterChildBoxes(bytes, view, 0, bytes.byteLength)) {
    if (top.type !== "moov") continue;
    for (const trak of iterChildBoxes(bytes, view, top.start + top.headerSize, top.end)) {
      if (trak.type !== "trak") continue;
      for (const mdia of iterChildBoxes(bytes, view, trak.start + trak.headerSize, trak.end)) {
        if (mdia.type !== "mdia") continue;
        for (const minf of iterChildBoxes(bytes, view, mdia.start + mdia.headerSize, mdia.end)) {
          if (minf.type !== "minf") continue;
          for (const stbl of iterChildBoxes(bytes, view, minf.start + minf.headerSize, minf.end)) {
            if (stbl.type !== "stbl") continue;
            for (const stsd of iterChildBoxes(bytes, view, stbl.start + stbl.headerSize, stbl.end)) {
              if (stsd.type !== "stsd") continue;
              const entriesStart = stsd.start + stsd.headerSize + STSD_FULLBOX_FIXED_BYTES;
              if (entriesStart > stsd.end) continue;
              for (const entry of iterChildBoxes(bytes, view, entriesStart, stsd.end)) {
                if (entry.type !== "av01") continue;
                const av01ChildrenStart = entry.start + entry.headerSize + VISUAL_SAMPLE_ENTRY_FIXED_BYTES;
                if (av01ChildrenStart > entry.end) continue;
                for (const child of iterChildBoxes(bytes, view, av01ChildrenStart, entry.end)) {
                  if (child.type !== "av1C") continue;
                  const payload = bytes.slice(child.start + child.headerSize, child.end);
                  found.push({
                    boxOffset: child.start,
                    boxSize: child.size,
                    payloadLength: payload.byteLength,
                    payload,
                    configObus: payload.byteLength > 4 ? payload.slice(4) : new Uint8Array(0),
                  });
                }
              }
            }
          }
        }
      }
    }
  }
  return found;
}
