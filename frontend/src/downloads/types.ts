/** Complete files only. Playlists, muxing and archives keep their own pipelines. */
export type DownloadTransport = "browser_native" | "browser_streaming" | "browser_blob";
export type DeliveryStatus = "queued" | "preparing" | "downloading" | "completed" | "failed" | "cancelled" | "handed-off" | "interrupted" | "manual";

/** Metadata from this attempt's complete-file probe; never reused across attempts. */
export interface SourceProbe {
  url: string;
  attachment: { url: string; filename: string } | null;
}

export interface DownloadRequest {
  id: string;
  url: string;
  routes: string[];
  /** Decoded file size declared for the exact source URL, never for a sibling route. */
  sourceSizes?: Record<string, number>;
  filename: string;
  /** From the selected file's evidenced format, independent of the CDN's Content-Type. */
  formatMime?: string;
  /** Optional Web UI locale (`zh-CN` | `en`) for localized user-facing transport errors. */
  locale?: string;
  /** Bounded non-last-route header + pre-commit trickle guard when small-file route probing was skipped. */
  smallRouteFailover?: boolean;
  startedAt?: number;
  probe?: SourceProbe;
  /** Only the fixed-host verified-range Worker may receive this request. */
  tbvideo?: boolean;
  tbvideoEvent?: { platform: "pipigx" | "zuiyou"; pid: string; vid: string };
}

export interface DownloadSnapshot {
  id: string;
  transport: DownloadTransport;
  status: DeliveryStatus;
  filename: string;
  url: string;
  loaded: number;
  total: number;
  /** True only when total was verified from the live response headers/range or completion. */
  totalIsExact?: boolean;
  speed: number;
  elapsed: number;
  averageSpeed: number;
  transferElapsed?: number;
  /** Completed observation of a streaming attempt. Bytes are decoded body offsets. */
  timing?: {
    firstBlockMs: number;
    windows: { from: number; to: number; ms: number; readMs: number; demandMs: number }[];
  };
  tbvideoAttempted?: boolean;
  workerBuild?: string;
  workerInstance?: string;
  finishedAt?: number;
  recoveryDeadline?: number;
  recoveryExpired?: boolean;
  ownerGone?: boolean;
  /** Worker snapshots are ordered independently of message arrival. Legacy workers omit this. */
  revision?: number;
  /** Admission precedes the browser's attachment request. */
  delivery?: "waiting" | "ready" | "claimed";
  /** Observation trouble is not proof that the underlying transfer stopped. */
  observation?: "unknown" | "stalled";
  error?: string;
}

export type DownloadObserver = (snapshot: DownloadSnapshot) => void;

export class StreamingUnavailableError extends Error {
  readonly safeToFallback = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StreamingUnavailableError";
  }
}

/** Operational failure strictly before START (no task record, no START RPC, no transfer).
 * Does not set `safeToFallback` (never authorizes RAM-buffered Blob fallback),
 * while proving zero duplicate-download risk for native attachment handoff. */
export class StreamingPreStartError extends Error {
  readonly safeForNativeFallback = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StreamingPreStartError";
  }
}
