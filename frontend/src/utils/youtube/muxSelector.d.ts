import type { Attachment, ReadyVariant, Source, Variant } from "../../types/media";

export type YouTubeMuxPairResult =
  | {
      ok: true;
      outputContainer: "mp4" | "webm";
      outputExtension: "mp4" | "webm";
      outputMimeType: "video/mp4" | "video/webm";
      videoVariant: ReadyVariant;
      audioVariant: ReadyVariant;
      videoSource: Source;
      audioSource: Source;
    }
  | {
      ok: false;
      reason: string;
    };

export function extractUrlClen(rawUrl: string): number;
export function selectYouTubeMuxPair(
  videoVariant: Variant | ReadyVariant | null | undefined,
  allVariants?: Variant[] | null,
  attachments?: Attachment[] | null,
): YouTubeMuxPairResult;
