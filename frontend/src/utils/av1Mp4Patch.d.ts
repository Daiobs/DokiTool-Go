export interface Av1ConfigBoxInfo {
  boxOffset: number;
  boxSize: number;
  payloadLength: number;
  payload: Uint8Array;
  configObus: Uint8Array;
}

export function isAv1VideoCodec(codec: unknown): boolean;

export function extractAv1SequenceHeaderObu(
  packetData: Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined,
): Uint8Array | null;

export function extractAv1SequenceHeaderFromAv1C(
  av1cPayload: Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined,
): Uint8Array | null;

export function patchAv1ConfigInMoov(
  moovData: Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined,
  seqHeaderObu: Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined,
): Uint8Array | null;

export function patchAv1ConfigInMp4Buffer(
  mp4Data: Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined,
  seqHeaderObu: Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined,
): Uint8Array | null;

export function inspectAv1ConfigBoxesInMp4(
  mp4Data: Uint8Array | ArrayBuffer | ArrayBufferView | null | undefined,
): Av1ConfigBoxInfo[];
