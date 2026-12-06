export interface ClipboardTextAreaLike {
  value: string;
  style: Record<string, string>;
  setAttribute: (name: string, value: string) => void;
  select: () => void;
  setSelectionRange?: (start: number, end: number) => void;
}

export interface ClipboardEnv {
  navigator?: {
    clipboard?: {
      writeText?: (text: string) => Promise<void>;
    };
  };
  document?: {
    createElement: (tag: string) => ClipboardTextAreaLike;
    body?: {
      appendChild: (node: ClipboardTextAreaLike) => void;
      removeChild: (node: ClipboardTextAreaLike) => void;
    };
    execCommand?: (commandId: string) => boolean;
  };
}

/**
 * Writes text to the clipboard in a single logical attempt: tries the async
 * Clipboard API once and falls back to a readonly hidden textarea +
 * `execCommand("copy")` only when the primary API is unavailable or rejects.
 */
export async function copyTextToClipboard(
  text: string,
  env: ClipboardEnv = globalThis as unknown as ClipboardEnv,
): Promise<boolean> {
  const value = String(text ?? "");
  if (!value) return false;

  const nav = env.navigator;
  if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
    try {
      await nav.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to legacy textarea selection copy once.
    }
  }

  const doc = env.document;
  if (!doc || !doc.body || typeof doc.createElement !== "function") {
    return false;
  }

  const ta = doc.createElement("textarea");
  ta.value = value;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  doc.body.appendChild(ta);
  try {
    ta.select();
    if (typeof ta.setSelectionRange === "function") {
      ta.setSelectionRange(0, value.length);
    }
    return typeof doc.execCommand === "function"
      ? Boolean(doc.execCommand("copy"))
      : false;
  } catch {
    return false;
  } finally {
    doc.body.removeChild(ta);
  }
}
