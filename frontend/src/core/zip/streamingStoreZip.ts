/**
 * Minimal sink interface accepted by `createStreamingStoreZipWriter`.
 *
 * Compatible with both Chrome MV3 Offscreen `OpfsSinkLike` and Web OPFS /
 * append-only Blob fallback sinks without coupling `src/core/zip` to
 * extension-only modules.
 */
export interface ZipWritableSink {
  write(chunk: Uint8Array): Promise<void>;
  writeAt?(position: number, chunk: Uint8Array): Promise<void>;
  truncate?(size: number): Promise<void>;
}

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_DATA_DESCRIPTOR_SIG = 0x08074b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

const ZIP_VERSION_20 = 20;
const ZIP_METHOD_STORE = 0;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const MAX_ZIP32_OFFSET = 0xffff_fffe;
const MAX_ZIP32_ENTRIES = 0xffff;

const textEncoder = new TextEncoder();

// Precomputed IEEE 802.3 CRC-32 lookup table (polynomial 0xEDB88320).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc: number, chunk: Uint8Array): number {
  let c = crc >>> 0;
  for (let i = 0; i < chunk.byteLength; i++) {
    c = CRC32_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

export function crc32Finish(crc: number): number {
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeDosDateTime(timestampMs: number): {
  dosTime: number;
  dosDate: number;
} {
  const d = new Date(
    Number.isFinite(timestampMs) && timestampMs > 0 ? timestampMs : Date.now(),
  );
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = d.getSeconds();
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds >> 1);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function dedupeZipEntryName(rawName: string, usedNames: Set<string>): string {
  const normalized = rawName.replace(/^\/+/, "") || "file.bin";
  if (!usedNames.has(normalized)) {
    usedNames.add(normalized);
    return normalized;
  }
  const slashIdx = normalized.lastIndexOf("/");
  const dir = slashIdx >= 0 ? normalized.slice(0, slashIdx + 1) : "";
  const leaf = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dotIdx = leaf.lastIndexOf(".");
  const stem = dotIdx > 0 ? leaf.slice(0, dotIdx) : leaf;
  const ext = dotIdx > 0 ? leaf.slice(dotIdx) : "";
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${dir}${stem} (${n})${ext}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
  }
  const fallback = `${dir}${stem}_${usedNames.size + 1}${ext}`;
  usedNames.add(fallback);
  return fallback;
}

interface CompletedZipEntry {
  nameBytes: Uint8Array;
  flags: number;
  crc32: number;
  size: number;
  localHeaderOffset: number;
  dosTime: number;
  dosDate: number;
}

interface ActiveZipEntry {
  entryName: string;
  nameBytes: Uint8Array;
  flags: number;
  localHeaderOffset: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  size: number;
}

export interface StreamingStoreZipWriter {
  readonly supportsRollback: boolean;
  beginEntry(entryName: string): Promise<string>;
  writeChunk(chunk: Uint8Array): Promise<void>;
  finishEntry(): Promise<{ entryName: string; bytes: number; crc32: number }>;
  rollbackEntry(): Promise<void>;
  finalize(): Promise<{ totalArchiveBytes: number; entryCount: number }>;
}

/**
 * Shared streaming PKZIP STORE (method 0, UTF-8) writer used by both Web SPA
 * and Chrome MV3 Extension.
 *
 * Memory model:
 * - Entry payload RAM: O(1) inside the writer (streams chunks directly to `sink`)
 * - ZIP central directory metadata RAM: O(entryCount) (~150-250 B/entry)
 *
 * - When `sink.writeAt` & `sink.truncate` are available (OPFS / random-access sink),
 *   writes a 30-byte Local File Header placeholder, streams entry bytes directly,
 *   and patches exact CRC-32 + sizes in place on completion (supporting exact
 *   rollback via `truncate` if an upstream route drops mid-entry).
 * - When random access is unavailable (e.g. incognito append-only Blob fallback),
 *   falls back seamlessly to standard PKZIP Data Descriptors (`0x0808`).
 */
export function createStreamingStoreZipWriter(
  sink: ZipWritableSink,
  options?: { now?: () => number },
): StreamingStoreZipWriter {
  const nowFn = options?.now ?? (() => Date.now());
  const supportsRandomAccess =
    typeof sink.writeAt === "function" && typeof sink.truncate === "function";
  const usedNames = new Set<string>();
  const completedEntries: CompletedZipEntry[] = [];
  let activeEntry: ActiveZipEntry | null = null;
  let currentOffset = 0;
  let finalized = false;

  const writeSequential = async (data: Uint8Array): Promise<void> => {
    if (data.byteLength === 0) return;
    if (currentOffset + data.byteLength > MAX_ZIP32_OFFSET) {
      throw new Error("ZIP 归档大小超过 4 GiB 标准上限");
    }
    if (supportsRandomAccess && sink.writeAt) {
      await sink.writeAt(currentOffset, data);
    } else {
      await sink.write(data);
    }
    currentOffset += data.byteLength;
  };

  return {
    supportsRollback: supportsRandomAccess,

    async beginEntry(rawEntryName: string): Promise<string> {
      if (finalized) {
        throw new Error("ZIP 写入器已完成归档");
      }
      if (activeEntry) {
        throw new Error("上一个 ZIP 条目尚未关闭");
      }
      if (completedEntries.length >= MAX_ZIP32_ENTRIES) {
        throw new Error("ZIP 条目数量超过标准上限");
      }

      const entryName = dedupeZipEntryName(rawEntryName, usedNames);
      const nameBytes = textEncoder.encode(entryName);
      if (nameBytes.byteLength > 0xffff) {
        throw new Error("ZIP 条目文件名过长");
      }

      const { dosTime, dosDate } = encodeDosDateTime(nowFn());
      const flags = supportsRandomAccess
        ? ZIP_FLAG_UTF8
        : ZIP_FLAG_UTF8 | ZIP_FLAG_DATA_DESCRIPTOR;
      const localHeaderOffset = currentOffset;

      const header = new Uint8Array(30 + nameBytes.byteLength);
      const view = new DataView(header.buffer);
      view.setUint32(0, ZIP_LOCAL_FILE_HEADER_SIG, true);
      view.setUint16(4, ZIP_VERSION_20, true);
      view.setUint16(6, flags, true);
      view.setUint16(8, ZIP_METHOD_STORE, true);
      view.setUint16(10, dosTime, true);
      view.setUint16(12, dosDate, true);
      view.setUint32(14, 0, true); // CRC-32 (patched on finish or in data descriptor)
      view.setUint32(18, 0, true); // Compressed size
      view.setUint32(22, 0, true); // Uncompressed size
      view.setUint16(26, nameBytes.byteLength, true);
      view.setUint16(28, 0, true); // Extra field length
      header.set(nameBytes, 30);

      await writeSequential(header);
      activeEntry = {
        entryName,
        nameBytes,
        flags,
        localHeaderOffset,
        dosTime,
        dosDate,
        crc: 0xffffffff,
        size: 0,
      };
      return entryName;
    },

    async writeChunk(chunk: Uint8Array): Promise<void> {
      if (!activeEntry) {
        throw new Error("尚未打开 ZIP 条目");
      }
      if (chunk.byteLength === 0) return;
      if (activeEntry.size + chunk.byteLength > MAX_ZIP32_OFFSET) {
        throw new Error("单个 ZIP 条目超过 4 GiB 上限");
      }
      await writeSequential(chunk);
      activeEntry.crc = crc32Update(activeEntry.crc, chunk);
      activeEntry.size += chunk.byteLength;
    },

    async finishEntry(): Promise<{
      entryName: string;
      bytes: number;
      crc32: number;
    }> {
      if (!activeEntry) {
        throw new Error("没有待关闭的 ZIP 条目");
      }
      const entry = activeEntry;
      activeEntry = null;
      const finalCrc = crc32Finish(entry.crc);

      if (supportsRandomAccess && sink.writeAt) {
        const patch = new Uint8Array(12);
        const view = new DataView(patch.buffer);
        view.setUint32(0, finalCrc, true);
        view.setUint32(4, entry.size, true);
        view.setUint32(8, entry.size, true);
        await sink.writeAt(entry.localHeaderOffset + 14, patch);
      } else {
        const desc = new Uint8Array(16);
        const view = new DataView(desc.buffer);
        view.setUint32(0, ZIP_DATA_DESCRIPTOR_SIG, true);
        view.setUint32(4, finalCrc, true);
        view.setUint32(8, entry.size, true);
        view.setUint32(12, entry.size, true);
        await writeSequential(desc);
      }

      completedEntries.push({
        nameBytes: entry.nameBytes,
        flags: entry.flags,
        crc32: finalCrc,
        size: entry.size,
        localHeaderOffset: entry.localHeaderOffset,
        dosTime: entry.dosTime,
        dosDate: entry.dosDate,
      });

      return {
        entryName: entry.entryName,
        bytes: entry.size,
        crc32: finalCrc,
      };
    },

    async rollbackEntry(): Promise<void> {
      if (!activeEntry) return;
      const entry = activeEntry;
      activeEntry = null;
      usedNames.delete(entry.entryName);
      if (supportsRandomAccess && sink.truncate) {
        await sink.truncate(entry.localHeaderOffset);
        currentOffset = entry.localHeaderOffset;
      }
    },

    async finalize(): Promise<{
      totalArchiveBytes: number;
      entryCount: number;
    }> {
      if (finalized) {
        return {
          totalArchiveBytes: currentOffset,
          entryCount: completedEntries.length,
        };
      }
      if (activeEntry) {
        throw new Error("仍有未关闭的 ZIP 条目，无法完成归档");
      }
      finalized = true;

      const centralDirOffset = currentOffset;
      let centralDirSize = 0;

      for (const entry of completedEntries) {
        const rec = new Uint8Array(46 + entry.nameBytes.byteLength);
        const view = new DataView(rec.buffer);
        view.setUint32(0, ZIP_CENTRAL_DIR_HEADER_SIG, true);
        view.setUint16(4, ZIP_VERSION_20, true); // Version made by
        view.setUint16(6, ZIP_VERSION_20, true); // Version needed
        view.setUint16(8, entry.flags, true);
        view.setUint16(10, ZIP_METHOD_STORE, true);
        view.setUint16(12, entry.dosTime, true);
        view.setUint16(14, entry.dosDate, true);
        view.setUint32(16, entry.crc32, true);
        view.setUint32(20, entry.size, true);
        view.setUint32(24, entry.size, true);
        view.setUint16(28, entry.nameBytes.byteLength, true);
        view.setUint16(30, 0, true); // Extra field length
        view.setUint16(32, 0, true); // Comment length
        view.setUint16(34, 0, true); // Disk number start
        view.setUint16(36, 0, true); // Internal attributes
        view.setUint32(38, 0, true); // External attributes
        view.setUint32(42, entry.localHeaderOffset, true);
        rec.set(entry.nameBytes, 46);
        await writeSequential(rec);
        centralDirSize += rec.byteLength;
      }

      const eocd = new Uint8Array(22);
      const eocdView = new DataView(eocd.buffer);
      eocdView.setUint32(0, ZIP_EOCD_SIG, true);
      eocdView.setUint16(4, 0, true); // Disk number
      eocdView.setUint16(6, 0, true); // Disk with central dir
      eocdView.setUint16(8, completedEntries.length, true);
      eocdView.setUint16(10, completedEntries.length, true);
      eocdView.setUint32(12, centralDirSize, true);
      eocdView.setUint32(16, centralDirOffset, true);
      eocdView.setUint16(20, 0, true); // Comment length
      await writeSequential(eocd);

      return {
        totalArchiveBytes: currentOffset,
        entryCount: completedEntries.length,
      };
    },
  };
}
