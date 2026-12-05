import type { Attachment, ReadyVariant, Source, Variant } from "../types/media";
import type { ProjectedYouTubeCaptions } from "../core/media/subtitleEngine";

export const YOUTUBE_OPFS_TEMP_PREFIX: string;
export const OPFS_STALE_TEMP_MAX_AGE_MS: number;
export const OPFS_QUOTA_HEADROOM_FACTOR: number;

export const DEFAULT_MUX_CHUNK_BYTES: number;
export const DEFAULT_MUX_AUDIO_CHUNK_BYTES: number;
export const DEFAULT_MUX_INITIAL_CHUNK_BYTES: number;
export const DEFAULT_MUX_PROGRESS_THROTTLE_MS: number;
export const DEFAULT_MUX_VIDEO_CONCURRENCY: number;
export const DEFAULT_MUX_AUDIO_CONCURRENCY: number;
export const DEFAULT_MUX_MAX_RETRIES: number;
export const MAX_IN_MEMORY_MUX_BYTES: number;

export const YOUTUBE_SW_DATA_URL: string;
export const YOUTUBE_PLAYER_API_URL: string;
export const VISITOR_DATA_TTL_MS: number;
export const YOUTUBE_TVHTML5_USER_AGENT: string;
export const MAX_HELPER_TITLE_CHARS: number;

export interface YouTubeHelperClientInfo {
  name: string;
  version: string;
}

export interface YouTubeHelperContextResponse {
  player_id: string;
  signature_timestamp: number;
  client: YouTubeHelperClientInfo;
  expires_at: string;
  supports_captions?: boolean;
}

export interface YouTubeHelperPrefetchOembed {
  title?: string;
  author?: string;
  thumbnail?: string;
}

export interface YouTubeHelperPrefetchPayload {
  video_id: string;
}

export interface YouTubeHelperPrefetchResult {
  visitorData: string;
  visitorDataExpiresAt?: number;
  oembed: YouTubeHelperPrefetchOembed | null;
}

export interface YouTubeHelperPlayerPayload {
  video_id: string;
  signature_timestamp: number;
  client: YouTubeHelperClientInfo;
  visitor_data?: string;
  oembed?: YouTubeHelperPrefetchOembed | null;
}

export interface YouTubeHelperVideoDetails {
  title?: string;
  author?: string;
  lengthSeconds?: number;
  thumbnail?: string;
}

export interface YouTubeHelperAudioTrack {
  id?: string;
  displayName?: string;
  audioIsDefault?: boolean;
}

export interface YouTubeHelperPlayerResult {
  playabilityStatus: {
    status: string;
    reason?: string;
  };
  streamingData: {
    formats: Record<string, unknown>[];
    adaptiveFormats: Record<string, unknown>[];
  } | null;
  videoDetails?: YouTubeHelperVideoDetails;
  captions?: ProjectedYouTubeCaptions;
}

export type YouTubeHelperSaveMode = "opfs" | "memory_buffer";

export interface YouTubeHelperProgressDetail {
  requestId: string;
  loaded: number;
  total: number;
  totalIsExact?: boolean;
  percent: number;
  phase?: "downloading" | "muxing" | "saving";
  mode?: YouTubeHelperSaveMode;
  statusText?: string;
}

export type YouTubeSaveOpfsFileFn = (
  file: File | Blob,
  filename: string,
  mimeType: string,
  tempName: string,
) => void | Promise<void>;

export type YouTubeSaveBufferFn = (
  buffer: ArrayBuffer,
  filename: string,
  mimeType: string,
) => void | Promise<void>;

export interface YouTubeHelperDownloadPayload {
  url: string;
  filename: string;
  size?: number;
  taskId?: string;
  onProgress?: (detail: YouTubeHelperProgressDetail) => void;
  signal?: AbortSignal;
  saveOpfsFile?: YouTubeSaveOpfsFileFn;
  saveBuffer?: YouTubeSaveBufferFn;
}

export interface YouTubeHelperMuxDownloadPayload {
  videoUrl: string;
  audioUrl: string;
  videoSize?: number;
  audioSize?: number;
  filename: string;
  outputContainer: "mp4" | "webm";
  taskId?: string;
  onProgress?: (detail: YouTubeHelperProgressDetail) => void;
  signal?: AbortSignal;
  saveOpfsFile?: YouTubeSaveOpfsFileFn;
  saveBuffer?: YouTubeSaveBufferFn;
}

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

export function isValidYouTubeVideoId(videoId: unknown): videoId is string;
export function extractYouTubeVideoId(rawUrl: string): string;
export function isValidSignatureTimestamp(sts: unknown): sts is number;
export function isValidTVHTML5Client(
  client: unknown,
): client is YouTubeHelperClientInfo;
export function isValidGooglevideoPlaybackUrl(rawUrl: unknown): rawUrl is string;
export function sanitizeHelperFilename(rawName: unknown): {
  ok: boolean;
  filename: string;
  error?: string;
};
export function extractUrlClen(rawUrl: unknown): number;
export function selectYouTubeMuxPair(
  videoVariant: Variant | null | undefined,
  allVariants: Variant[] | null | undefined,
  attachments?: Attachment[] | null,
): YouTubeMuxPairResult;
export function isValidVisitorDataToken(token: unknown): token is string;
export function extractVisitorDataFromSwResponse(rawText: string): string;
export function sanitizeHelperText(raw: unknown, maxChars?: number): string;
export function isValidYouTubeThumbnailUrl(rawUrl: unknown): rawUrl is string;
export function sanitizeVideoDetails(
  rawDetails: unknown,
): YouTubeHelperVideoDetails | null;
export function buildTVHTML5PlayerPayload(params: {
  video_id: string;
  signature_timestamp: number;
  client: YouTubeHelperClientInfo;
  visitorData?: string;
}): Record<string, unknown>;
export function sanitizePlayerApiResponse(
  raw: unknown,
): YouTubeHelperPlayerResult;
export function cleanupLeftoverYouTubeOpfsTempFiles(options?: {
  storage?: StorageManager | Record<string, unknown> | null;
  locks?: LockManager | Record<string, unknown> | null;
  now?: () => number;
  maxAgeMs?: number;
  activeNames?: Set<string> | null;
}): Promise<number>;

export interface YouTubeOffscreenRuntimeOptions {
  fetchFn?: typeof fetch;
  opfsStorage?: StorageManager | Record<string, unknown> | null;
  webLocks?: LockManager | Record<string, unknown> | null;
  now?: () => number;
  mediabunny?: Record<string, unknown> | null;
  muxConfig?: {
    chunkSize?: number;
    audioChunkSize?: number;
    initialChunkSize?: number;
    videoCacheBytes?: number;
    audioCacheBytes?: number;
    progressThrottleMs?: number;
    videoConcurrency?: number;
    audioConcurrency?: number;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    chunkTimeoutMs?: number;
    maxBufferBytes?: number;
  };
  saveBuffer?: YouTubeSaveBufferFn | null;
  saveOpfsFile?: YouTubeSaveOpfsFileFn | null;
}

export interface YouTubeOffscreenRuntime {
  getVisitorData(options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string>;
  requestPrefetch(
    payload: YouTubeHelperPrefetchPayload,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<YouTubeHelperPrefetchResult>;
  requestPlayer(
    payload: YouTubeHelperPlayerPayload,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<YouTubeHelperPlayerResult>;
  downloadDirect(
    payload: YouTubeHelperDownloadPayload,
  ): Promise<{ filename: string; mode: YouTubeHelperSaveMode }>;
  downloadMux(
    payload: YouTubeHelperMuxDownloadPayload,
  ): Promise<{ filename: string; mode: YouTubeHelperSaveMode }>;
  cleanupStaleOpfsTempFiles(): Promise<number>;
  dispose(): void;
}

export function createYouTubeOffscreenRuntime(
  options?: YouTubeOffscreenRuntimeOptions,
): YouTubeOffscreenRuntime;
