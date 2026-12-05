// Re-export shared pure-TS streaming PKZIP STORE writer from core/zip so
// existing extension imports and unit tests remain 100% backward compatible.
export {
  crc32Update,
  crc32Finish,
  createStreamingStoreZipWriter,
  type StreamingStoreZipWriter,
  type ZipWritableSink,
} from "../core/zip/streamingStoreZip";
