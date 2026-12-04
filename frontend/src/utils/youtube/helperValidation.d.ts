export const MAX_HELPER_TITLE_CHARS: number;
export function isValidYouTubeVideoId(videoId: unknown): videoId is string;
export function extractYouTubeVideoId(rawUrl: string): string;
export function isValidSignatureTimestamp(sts: unknown): sts is number;
export function isValidTVHTML5Client(
  client: unknown,
): client is { name: string; version: string };
export function isValidGooglevideoPlaybackUrl(rawUrl: unknown): rawUrl is string;
export function isValidYouTubeThumbnailUrl(rawUrl: unknown): rawUrl is string;
export function isValidVisitorDataToken(token: unknown): token is string;
export function extractVisitorDataFromSwResponse(text: string): string;
export function sanitizeHelperFilename(rawName: unknown): {
  ok: boolean;
  filename: string;
  error?: string;
};
export function sanitizeHelperText(raw: unknown, maxChars?: number): string;
