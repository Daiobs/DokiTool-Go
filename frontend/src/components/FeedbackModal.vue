<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";
import { apiConfig } from "../services/apiConfig";

const MAX_DESCRIPTION_LEN = 2000;
const MIN_DESCRIPTION_LEN = 5;
const MAX_CONTACT_LEN = 160;
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ALLOWED_IMAGE_EXT_RE = /\.(jpe?g|png|webp)$/i;

const props = withDefaults(
  defineProps<{
    locale?: string;
    pageContext?: string;
  }>(),
  {
    locale: "zh-CN",
    pageContext: "home",
  },
);

const emit = defineEmits<{
  (e: "close"): void;
  (e: "submitted", payload: { id: string; hasScreenshot: boolean }): void;
}>();

const dialogRef = ref<HTMLElement | null>(null);
const descriptionRef = ref<HTMLTextAreaElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);

const description = ref("");
const contact = ref("");
const honeypot = ref("");
const selectedFile = ref<File | null>(null);
const previewUrl = ref("");
const isDragging = ref(false);
const submitting = ref(false);
const errorMessage = ref("");
const receipt = ref<{
  id: string;
  retentionDays: number;
  hasScreenshot: boolean;
} | null>(null);

let previousFocusEl: HTMLElement | null = null;
let previousBodyOverflow = "";

const isEn = computed(() => props.locale === "en");

const copy = computed(() => {
  if (isEn.value) {
    return {
      title: "Report an Issue",
      subtitle:
        "Encountered a parse failure, download snag, or layout bug? Share details below and we will follow up.",
      closeLabel: "Close feedback dialog",
      descLabel: "Issue Description",
      requiredBadge: "Required",
      optionalBadge: "Optional",
      descPlaceholder:
        "Describe what happened (e.g., platform name, error message, browser/device)...",
      privacyNotice:
        "Do not enter passwords, cookies, Bearer tokens, or private signed URLs. Feedback is used solely for troubleshooting and automatically deleted after 30 days.",
      screenshotLabel: "Screenshot",
      dropzoneTitle: "Click, drag, or paste (Ctrl/Cmd+V) a screenshot",
      dropzoneHint: "JPG / PNG / WebP · Max 5 MB · EXIF metadata stripped automatically",
      removeScreenshot: "Remove screenshot",
      contactLabel: "Contact",
      contactPlaceholder: "Email, WeChat, or Telegram (optional, for follow-up only)",
      cancel: "Cancel",
      submit: "Submit Feedback",
      submitting: "Submitting...",
      successTitle: "Feedback Received",
      successBody:
        "Thank you for helping improve DokiTool. Your report has been saved securely and will be automatically purged after 30 days.",
      receiptIdLabel: "Reference ID",
      submitAnother: "Submit Another",
      done: "Done",
      errTooShort: `Please enter at least ${MIN_DESCRIPTION_LEN} characters describing the issue.`,
      errTooLong: `Description must be ${MAX_DESCRIPTION_LEN} characters or fewer.`,
      errContactTooLong: `Contact must be ${MAX_CONTACT_LEN} characters or fewer.`,
      errFileType: "Only JPG, PNG, and WebP images are supported.",
      errFileSize: "Screenshot must be 5 MB or smaller.",
      errTimeout: "Upload timed out. Please check your connection or try a smaller screenshot.",
      errNetwork: "Network error while sending feedback. Please check your connection and try again.",
      errServiceDisabled: "In-app feedback storage is currently unavailable on this server.",
      errGeneric: "Failed to submit feedback. Please try again later.",
    };
  }
  return {
    title: "遇到了什么问题？",
    subtitle: "遇到解析失败、下载异常或界面问题？欢迎填写具体情况，我们会尽快排查。",
    closeLabel: "关闭反馈弹窗",
    descLabel: "问题描述",
    requiredBadge: "必填",
    optionalBadge: "选填",
    descPlaceholder: "请尽量说明遇到问题的平台、报错信息以及使用的浏览器或设备…",
    privacyNotice:
      "请勿填写账号密码、Cookie、Bearer 令牌或带签名的私有链接；提交内容仅用于问题排查，服务端最长留存 30 天后自动清理。",
    screenshotLabel: "问题截图",
    dropzoneTitle: "点击、拖拽或按 Ctrl/Cmd+V 粘贴截图",
    dropzoneHint: "支持 JPG / PNG / WebP · 单张不超过 5 MB · 自动清除 EXIF 信息",
    removeScreenshot: "移除截图",
    contactLabel: "联系方式",
    contactPlaceholder: "邮箱 / 微信 / Telegram 等（选填，仅用于跟进回复）",
    cancel: "取消",
    submit: "提交反馈",
    submitting: "正在提交…",
    successTitle: "反馈已收到",
    successBody: "感谢反馈！问题记录已安全保存，仅用于排查跟进，30 天后将自动清理。",
    receiptIdLabel: "反馈编号",
    submitAnother: "继续反馈",
    done: "完成",
    errTooShort: `问题描述至少需要填写 ${MIN_DESCRIPTION_LEN} 个字符。`,
    errTooLong: `问题描述不能超过 ${MAX_DESCRIPTION_LEN} 个字符。`,
    errContactTooLong: `联系方式不能超过 ${MAX_CONTACT_LEN} 个字符。`,
    errFileType: "仅支持上传 JPG、PNG 或 WebP 格式的图片。",
    errFileSize: "单张截图不能超过 5 MB。",
    errTimeout: "上传超时，请检查网络连接或压缩截图后重试。",
    errNetwork: "网络请求失败，请检查网络连接后重试。",
    errServiceDisabled: "当前站点暂未启用问题反馈存储，请稍后再试。",
    errGeneric: "提交失败，请稍后重试。",
  };
});

const trimmedDescLength = computed(() => [...description.value.trim()].length);
const canSubmit = computed(
  () =>
    !submitting.value &&
    trimmedDescLength.value >= MIN_DESCRIPTION_LEN &&
    trimmedDescLength.value <= MAX_DESCRIPTION_LEN,
);
const selectedFileName = computed(() => {
  const f = selectedFile.value;
  if (!f) return "";
  if (f.name && f.name.trim()) return f.name.trim();
  const mime = (f.type || "").toLowerCase();
  if (mime === "image/jpeg") return "screenshot.jpg";
  if (mime === "image/webp") return "screenshot.webp";
  return "screenshot.png";
});

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function revokePreviewUrl() {
  if (previewUrl.value && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(previewUrl.value);
    } catch {
      // Ignore revoke errors
    }
  }
  previewUrl.value = "";
}

function clearScreenshot() {
  revokePreviewUrl();
  selectedFile.value = null;
  if (fileInputRef.value) {
    fileInputRef.value.value = "";
  }
}

function applyFile(file: File | null | undefined) {
  errorMessage.value = "";
  if (!file) return;
  const mime = (file.type || "").toLowerCase();
  const validMime = mime ? ALLOWED_IMAGE_MIMES.has(mime) : ALLOWED_IMAGE_EXT_RE.test(file.name || "");
  if (!validMime) {
    errorMessage.value = copy.value.errFileType;
    if (fileInputRef.value) fileInputRef.value.value = "";
    return;
  }
  if (file.size <= 0 || file.size > MAX_SCREENSHOT_BYTES) {
    errorMessage.value = copy.value.errFileSize;
    if (fileInputRef.value) fileInputRef.value.value = "";
    return;
  }
  revokePreviewUrl();
  selectedFile.value = file;
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      previewUrl.value = URL.createObjectURL(file);
    } catch {
      previewUrl.value = "";
    }
  }
}

function handleFileChange(event: Event) {
  const input = event.target as HTMLInputElement | null;
  applyFile(input?.files?.[0]);
}

function handleDrop(event: DragEvent) {
  isDragging.value = false;
  applyFile(event.dataTransfer?.files?.[0]);
}

function extractClipboardImageFile(data: DataTransfer | null | undefined): File | null {
  if (!data) return null;
  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i += 1) {
      const item = data.items[i];
      if (item && item.kind === "file" && (!item.type || item.type.toLowerCase().startsWith("image/"))) {
        const file = item.getAsFile?.();
        if (file) return file;
      }
    }
  }
  if (data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i += 1) {
      const file = data.files[i];
      if (
        file &&
        (!file.type ||
          file.type.toLowerCase().startsWith("image/") ||
          ALLOWED_IMAGE_EXT_RE.test(file.name || ""))
      ) {
        return file;
      }
    }
  }
  return null;
}

function handlePaste(event: ClipboardEvent) {
  if (submitting.value || receipt.value) return;
  const pastedImage = extractClipboardImageFile(event.clipboardData);
  if (!pastedImage) return;
  event.preventDefault();
  applyFile(pastedImage);
}

function triggerFilePicker() {
  fileInputRef.value?.click();
}

function resetFormForAnother() {
  description.value = "";
  contact.value = "";
  honeypot.value = "";
  errorMessage.value = "";
  clearScreenshot();
  receipt.value = null;
  void nextTick(() => {
    descriptionRef.value?.focus();
  });
}

function resolveFeedbackEndpoint(): string {
  const base = apiConfig?.baseUrl ? `${apiConfig.baseUrl}/api/feedback` : "/api/feedback";
  return `${base}?schema_version=1.0`;
}

function formatRateLimitMessage(retryAfterSeconds: number): string {
  const sec = Math.max(1, Math.round(retryAfterSeconds || 60));
  if (isEn.value) {
    return `Too many submissions right now. Please wait ${sec}s before trying again.`;
  }
  return `提交过于频繁，请约 ${sec} 秒后再试。`;
}

async function handleSubmit() {
  if (submitting.value) return;
  errorMessage.value = "";

  const cleanDesc = description.value.trim();
  const descLen = [...cleanDesc].length;
  if (descLen < MIN_DESCRIPTION_LEN) {
    errorMessage.value = copy.value.errTooShort;
    descriptionRef.value?.focus();
    return;
  }
  if (descLen > MAX_DESCRIPTION_LEN) {
    errorMessage.value = copy.value.errTooLong;
    return;
  }
  const cleanContact = contact.value.trim();
  if ([...cleanContact].length > MAX_CONTACT_LEN) {
    errorMessage.value = copy.value.errContactTooLong;
    return;
  }
  if (selectedFile.value && selectedFile.value.size > MAX_SCREENSHOT_BYTES) {
    errorMessage.value = copy.value.errFileSize;
    return;
  }

  const form = new FormData();
  form.append("description", cleanDesc);
  if (cleanContact) {
    form.append("contact", cleanContact);
  }
  form.append("locale", isEn.value ? "en" : "zh-CN");
  if (props.pageContext) {
    form.append("page", props.pageContext);
  }
  if (honeypot.value) {
    form.append("website", honeypot.value);
  }
  if (selectedFile.value) {
    form.append("screenshot", selectedFile.value, selectedFileName.value || "screenshot.png");
  }

  submitting.value = true;
  try {
    const resp = await fetch(resolveFeedbackEndpoint(), {
      method: "POST",
      body: form,
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });

    const payload = await resp.json().catch(() => null);
    if (
      (resp.status === 201 || resp.status === 200) &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === "OK" &&
      (payload as { data?: { id?: unknown } }).data?.id
    ) {
      const data = (payload as {
        data: { id: string; retention_days?: number; has_screenshot?: boolean };
      }).data;
      receipt.value = {
        id: String(data.id),
        retentionDays: Number(data.retention_days) || 30,
        hasScreenshot: Boolean(data.has_screenshot),
      };
      clearScreenshot();
      emit("submitted", {
        id: receipt.value.id,
        hasScreenshot: receipt.value.hasScreenshot,
      });
      return;
    }

    if (resp.status === 429) {
      const retryHeader = Number(resp.headers?.get?.("Retry-After") || "0");
      const retryBody = Number(
        (payload as { error?: { retry_after_seconds?: unknown } } | null)?.error
          ?.retry_after_seconds || 0,
      );
      errorMessage.value = formatRateLimitMessage(retryBody || retryHeader || 60);
      return;
    }
    if (resp.status === 413) {
      errorMessage.value = copy.value.errFileSize;
      return;
    }
    if (resp.status === 408 || resp.status === 504) {
      const serverMsg = (payload as { error?: { message?: unknown } } | null)?.error?.message;
      errorMessage.value =
        !isEn.value && typeof serverMsg === "string" && serverMsg
          ? serverMsg
          : copy.value.errTimeout;
      return;
    }
    if (resp.status === 503) {
      const serverMsg = (payload as { error?: { message?: unknown } } | null)?.error?.message;
      errorMessage.value =
        !isEn.value && typeof serverMsg === "string" && serverMsg
          ? serverMsg
          : copy.value.errServiceDisabled;
      return;
    }

    const apiMsg = (payload as { error?: { message?: unknown } } | null)?.error?.message;
    if (!isEn.value && typeof apiMsg === "string" && apiMsg) {
      errorMessage.value = apiMsg;
    } else if (resp.status === 400 || resp.status === 415) {
      errorMessage.value = isEn.value
        ? "Please check your feedback text or screenshot format (JPG/PNG/WebP, max 5 MB)."
        : copy.value.errGeneric;
    } else {
      errorMessage.value = copy.value.errGeneric;
    }
  } catch {
    errorMessage.value = copy.value.errNetwork;
  } finally {
    submitting.value = false;
  }
}

function getFocusableElements(): HTMLElement[] {
  const root = dialogRef.value;
  if (!root || typeof root.querySelectorAll !== "function") return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]):not([tabindex="-1"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true");
}

function handleKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && !submitting.value) {
    e.preventDefault();
    emit("close");
    return;
  }
  if (e.key !== "Tab") return;
  const focusable = getFocusableElements();
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (e.shiftKey) {
    if (!active || active === first) {
      e.preventDefault();
      last.focus();
    }
  } else if (active === last) {
    e.preventDefault();
    first.focus();
  }
}

function handleBackdropClick(event: MouseEvent) {
  if (event.target === event.currentTarget && !submitting.value) {
    emit("close");
  }
}

onMounted(() => {
  if (typeof document !== "undefined") {
    previousFocusEl = document.activeElement as HTMLElement | null;
    previousBodyOverflow = document.body?.style?.overflow || "";
    if (document.body?.style) {
      document.body.style.overflow = "hidden";
    }
    document.addEventListener("keydown", handleKeydown);
    document.addEventListener("paste", handlePaste);
  }
  void nextTick(() => {
    descriptionRef.value?.focus();
  });
});

onUnmounted(() => {
  revokePreviewUrl();
  if (typeof document !== "undefined") {
    document.removeEventListener("keydown", handleKeydown);
    document.removeEventListener("paste", handlePaste);
    if (document.body?.style) {
      document.body.style.overflow = previousBodyOverflow;
    }
  }
  previousFocusEl?.focus?.();
});
</script>

<template>
  <Teleport to="body">
    <div
      class="fb-backdrop"
      data-testid="feedback-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="feedback-modal-title"
      @click="handleBackdropClick"
    >
      <div ref="dialogRef" class="fb-dialog" data-testid="feedback-modal">
        <div class="fb-header">
          <div class="fb-header-copy">
            <div class="fb-title-row">
              <span class="fb-title-icon" aria-hidden="true">
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                  <path d="M12 8v4" />
                  <path d="M12 16h.01" />
                </svg>
              </span>
              <h2 id="feedback-modal-title" class="fb-title">{{ copy.title }}</h2>
            </div>
            <p class="fb-subtitle">{{ copy.subtitle }}</p>
          </div>
          <button
            type="button"
            class="fb-close-btn"
            data-testid="feedback-close-btn"
            :aria-label="copy.closeLabel"
            :disabled="submitting"
            @click="emit('close')"
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div v-if="receipt" class="fb-success" data-testid="feedback-success-panel" role="status">
          <div class="fb-success-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10" />
              <path d="m9 12 2 2 4-4" />
            </svg>
          </div>
          <h3 class="fb-success-title">{{ copy.successTitle }}</h3>
          <p class="fb-success-body">{{ copy.successBody }}</p>
          <div class="fb-receipt-chip">
            <span class="fb-receipt-label">{{ copy.receiptIdLabel }}</span>
            <code class="fb-receipt-id" data-testid="feedback-receipt-id">{{ receipt.id }}</code>
          </div>
          <div class="fb-actions">
            <button
              type="button"
              class="fb-btn fb-btn--secondary"
              data-testid="feedback-submit-another-btn"
              @click="resetFormForAnother"
            >
              {{ copy.submitAnother }}
            </button>
            <button
              type="button"
              class="fb-btn fb-btn--primary"
              data-testid="feedback-done-btn"
              @click="emit('close')"
            >
              {{ copy.done }}
            </button>
          </div>
        </div>

        <form v-else class="fb-form" novalidate @submit.prevent="handleSubmit">
          <!-- Hidden anti-spam honeypot field -->
          <div class="fb-hp" aria-hidden="true">
            <label for="fb-website-hp">Website</label>
            <input
              id="fb-website-hp"
              v-model="honeypot"
              type="text"
              name="website"
              tabindex="-1"
              autocomplete="off"
            />
          </div>

          <div class="fb-field">
            <div class="fb-label-row">
              <label for="fb-description" class="fb-label">
                {{ copy.descLabel }}
                <span class="fb-badge fb-badge--required">{{ copy.requiredBadge }}</span>
              </label>
              <span class="fb-counter" :class="{ 'fb-counter--warn': trimmedDescLength > MAX_DESCRIPTION_LEN }">
                {{ trimmedDescLength }} / {{ MAX_DESCRIPTION_LEN }}
              </span>
            </div>
            <textarea
              id="fb-description"
              ref="descriptionRef"
              v-model="description"
              data-testid="feedback-description-input"
              class="fb-textarea"
              rows="4"
              :maxlength="MAX_DESCRIPTION_LEN"
              :placeholder="copy.descPlaceholder"
              :disabled="submitting"
              required
            ></textarea>
            <p class="fb-privacy-hint" data-testid="feedback-privacy-hint">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
              <span>{{ copy.privacyNotice }}</span>
            </p>
          </div>

          <div class="fb-field">
            <div class="fb-label-row">
              <label class="fb-label" for="fb-screenshot-input">
                {{ copy.screenshotLabel }}
                <span class="fb-badge fb-badge--optional">{{ copy.optionalBadge }}</span>
              </label>
            </div>
            <input
              id="fb-screenshot-input"
              ref="fileInputRef"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              class="fb-sr-only"
              data-testid="feedback-file-input"
              :disabled="submitting"
              @change="handleFileChange"
            />
            <div v-if="selectedFile" class="fb-preview-card" data-testid="feedback-preview-card">
              <img
                v-if="previewUrl"
                :src="previewUrl"
                :alt="selectedFileName"
                class="fb-preview-thumb"
                data-testid="feedback-preview-img"
              />
              <div class="fb-preview-meta">
                <span class="fb-preview-name" data-testid="feedback-preview-name">{{ selectedFileName }}</span>
                <span class="fb-preview-size">{{ formatFileSize(selectedFile.size) }}</span>
              </div>
              <button
                type="button"
                class="fb-remove-btn"
                data-testid="feedback-remove-screenshot-btn"
                :disabled="submitting"
                @click="clearScreenshot"
              >
                {{ copy.removeScreenshot }}
              </button>
            </div>
            <button
              v-else
              type="button"
              class="fb-dropzone"
              :class="{ 'fb-dropzone--drag': isDragging }"
              data-testid="feedback-dropzone"
              :disabled="submitting"
              @click="triggerFilePicker"
              @dragover.prevent="isDragging = true"
              @dragleave.prevent="isDragging = false"
              @drop.prevent="handleDrop"
            >
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3" y="3" width="18" height="18" rx="3" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <path d="m21 15-5-5L5 21" />
              </svg>
              <span class="fb-dropzone-title">{{ copy.dropzoneTitle }}</span>
              <span class="fb-dropzone-hint">{{ copy.dropzoneHint }}</span>
            </button>
          </div>

          <div class="fb-field">
            <div class="fb-label-row">
              <label for="fb-contact" class="fb-label">
                {{ copy.contactLabel }}
                <span class="fb-badge fb-badge--optional">{{ copy.optionalBadge }}</span>
              </label>
            </div>
            <input
              id="fb-contact"
              v-model="contact"
              type="text"
              data-testid="feedback-contact-input"
              class="fb-input"
              :maxlength="MAX_CONTACT_LEN"
              :placeholder="copy.contactPlaceholder"
              :disabled="submitting"
            />
          </div>

          <p
            v-if="errorMessage"
            class="fb-error"
            role="alert"
            data-testid="feedback-error-banner"
          >
            {{ errorMessage }}
          </p>

          <div class="fb-actions">
            <button
              type="button"
              class="fb-btn fb-btn--secondary"
              :disabled="submitting"
              @click="emit('close')"
            >
              {{ copy.cancel }}
            </button>
            <button
              type="submit"
              class="fb-btn fb-btn--primary"
              data-testid="feedback-submit-btn"
              :disabled="!canSubmit"
            >
              {{ submitting ? copy.submitting : copy.submit }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.fb-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(15, 23, 42, 0.62);
  backdrop-filter: blur(6px);
  overflow-y: auto;
}

.fb-dialog {
  width: 100%;
  max-width: 32rem;
  max-height: calc(100vh - 2rem);
  overflow-y: auto;
  border-radius: 1.25rem;
  border: 1px solid rgba(226, 232, 240, 0.9);
  background: #ffffff;
  color: #0f172a;
  padding: 1.35rem 1.4rem;
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.28);
}

.dark .fb-dialog {
  border-color: rgba(51, 65, 85, 0.9);
  background: #0f172a;
  color: #f8fafc;
  box-shadow: 0 24px 60px rgba(2, 6, 23, 0.65);
}

.fb-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 1rem;
}

.fb-title-row {
  display: flex;
  align-items: center;
  gap: 0.55rem;
}

.fb-title-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: 0.65rem;
  background: rgba(99, 102, 241, 0.12);
  color: #4f46e5;
  flex-shrink: 0;
}

.dark .fb-title-icon {
  background: rgba(99, 102, 241, 0.22);
  color: #a5b4fc;
}

.fb-title {
  margin: 0;
  font-size: 1.05rem;
  font-weight: 700;
  line-height: 1.3;
}

.fb-subtitle {
  margin: 0.35rem 0 0;
  font-size: 0.8125rem;
  line-height: 1.5;
  color: #64748b;
}

.dark .fb-subtitle {
  color: #94a3b8;
}

.fb-close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: 0.55rem;
  border: 0;
  background: transparent;
  color: #64748b;
  cursor: pointer;
  flex-shrink: 0;
}

.fb-close-btn:hover {
  background: #f1f5f9;
  color: #0f172a;
}

.dark .fb-close-btn:hover {
  background: #1e293b;
  color: #f8fafc;
}

.fb-form {
  display: flex;
  flex-direction: column;
  gap: 0.95rem;
}

.fb-hp {
  position: absolute;
  left: -9999px;
  width: 1px;
  height: 1px;
  overflow: hidden;
  opacity: 0;
  pointer-events: none;
}

.fb-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.fb-field {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.fb-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.fb-label {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.84rem;
  font-weight: 600;
}

.fb-badge {
  font-size: 0.7rem;
  font-weight: 600;
  padding: 0.1rem 0.4rem;
  border-radius: 999px;
}

.fb-badge--required {
  background: rgba(239, 68, 68, 0.1);
  color: #dc2626;
}

.dark .fb-badge--required {
  background: rgba(248, 113, 113, 0.18);
  color: #fca5a5;
}

.fb-badge--optional {
  background: #f1f5f9;
  color: #64748b;
}

.dark .fb-badge--optional {
  background: #1e293b;
  color: #94a3b8;
}

.fb-counter {
  font-size: 0.75rem;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.fb-counter--warn {
  color: #dc2626;
}

.fb-textarea,
.fb-input {
  width: 100%;
  box-sizing: border-box;
  border-radius: 0.75rem;
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #0f172a;
  font-size: 0.875rem;
  line-height: 1.5;
  padding: 0.65rem 0.8rem;
  outline: none;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.fb-textarea {
  resize: vertical;
  min-height: 6.25rem;
}

.fb-textarea:focus,
.fb-input:focus {
  border-color: #6366f1;
  background: #ffffff;
  box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.16);
}

.dark .fb-textarea,
.dark .fb-input {
  border-color: #334155;
  background: #1e293b;
  color: #f8fafc;
}

.dark .fb-textarea:focus,
.dark .fb-input:focus {
  border-color: #818cf8;
  background: #0f172a;
  box-shadow: 0 0 0 3px rgba(129, 140, 248, 0.2);
}

.fb-privacy-hint {
  margin: 0;
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  font-size: 0.75rem;
  line-height: 1.45;
  color: #92400e;
  background: rgba(254, 243, 199, 0.6);
  border: 1px solid rgba(245, 158, 11, 0.3);
  border-radius: 0.65rem;
  padding: 0.45rem 0.6rem;
}

.fb-privacy-hint svg {
  flex-shrink: 0;
  margin-top: 0.1rem;
}

.dark .fb-privacy-hint {
  color: #fde68a;
  background: rgba(120, 53, 15, 0.25);
  border-color: rgba(245, 158, 11, 0.3);
}

.fb-dropzone {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  padding: 0.95rem 0.75rem;
  border-radius: 0.85rem;
  border: 1.5px dashed #cbd5e1;
  background: #f8fafc;
  color: #475569;
  cursor: pointer;
  text-align: center;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.fb-dropzone:hover,
.fb-dropzone--drag {
  border-color: #6366f1;
  background: rgba(99, 102, 241, 0.06);
  color: #4338ca;
}

.dark .fb-dropzone {
  border-color: #334155;
  background: #1e293b;
  color: #cbd5e1;
}

.dark .fb-dropzone:hover,
.dark .fb-dropzone--drag {
  border-color: #818cf8;
  background: rgba(99, 102, 241, 0.14);
  color: #c7d2fe;
}

.fb-dropzone-title {
  font-size: 0.84rem;
  font-weight: 600;
}

.fb-dropzone-hint {
  font-size: 0.73rem;
  color: #64748b;
}

.dark .fb-dropzone-hint {
  color: #94a3b8;
}

.fb-preview-card {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.55rem 0.65rem;
  border-radius: 0.85rem;
  border: 1px solid #cbd5e1;
  background: #f8fafc;
}

.dark .fb-preview-card {
  border-color: #334155;
  background: #1e293b;
}

.fb-preview-thumb {
  width: 3.5rem;
  height: 3.5rem;
  border-radius: 0.5rem;
  object-fit: cover;
  border: 1px solid rgba(148, 163, 184, 0.35);
  flex-shrink: 0;
}

.fb-preview-meta {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}

.fb-preview-name {
  font-size: 0.82rem;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fb-preview-size {
  font-size: 0.74rem;
  color: #64748b;
}

.dark .fb-preview-size {
  color: #94a3b8;
}

.fb-remove-btn {
  border: 1px solid rgba(239, 68, 68, 0.35);
  background: rgba(239, 68, 68, 0.08);
  color: #dc2626;
  border-radius: 0.55rem;
  padding: 0.3rem 0.6rem;
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.dark .fb-remove-btn {
  border-color: rgba(248, 113, 113, 0.4);
  background: rgba(239, 68, 68, 0.16);
  color: #fca5a5;
}

.fb-error {
  margin: 0;
  padding: 0.55rem 0.75rem;
  border-radius: 0.7rem;
  border: 1px solid rgba(239, 68, 68, 0.35);
  background: rgba(254, 226, 226, 0.7);
  color: #b91c1c;
  font-size: 0.8125rem;
  line-height: 1.45;
}

.dark .fb-error {
  border-color: rgba(248, 113, 113, 0.35);
  background: rgba(127, 29, 29, 0.35);
  color: #fecaca;
}

.fb-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.6rem;
  margin-top: 0.25rem;
}

.fb-btn {
  border-radius: 0.7rem;
  padding: 0.55rem 1rem;
  font-size: 0.84rem;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.15s ease, background-color 0.15s ease;
}

.fb-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.fb-btn--secondary {
  border: 1px solid #cbd5e1;
  background: #ffffff;
  color: #334155;
}

.fb-btn--secondary:hover:not(:disabled) {
  background: #f1f5f9;
}

.dark .fb-btn--secondary {
  border-color: #334155;
  background: #1e293b;
  color: #e2e8f0;
}

.dark .fb-btn--secondary:hover:not(:disabled) {
  background: #334155;
}

.fb-btn--primary {
  border: 0;
  background-color: #4f46e5;
  background-image: linear-gradient(135deg, #4f46e5, #6366f1);
  color: #ffffff;
}

.fb-btn--primary:hover:not(:disabled) {
  opacity: 0.94;
}

.fb-success {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 0.65rem;
  padding: 0.6rem 0.25rem 0.25rem;
}

.fb-success-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 3.25rem;
  height: 3.25rem;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  color: #059669;
}

.dark .fb-success-icon {
  background: rgba(16, 185, 129, 0.22);
  color: #34d399;
}

.fb-success-title {
  margin: 0;
  font-size: 1.05rem;
  font-weight: 700;
}

.fb-success-body {
  margin: 0;
  font-size: 0.84rem;
  line-height: 1.55;
  color: #475569;
}

.dark .fb-success-body {
  color: #cbd5e1;
}

.fb-receipt-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.4rem 0.75rem;
  border-radius: 0.65rem;
  background: #f1f5f9;
  font-size: 0.78rem;
}

.dark .fb-receipt-chip {
  background: #1e293b;
}

.fb-receipt-label {
  color: #64748b;
}

.dark .fb-receipt-label {
  color: #94a3b8;
}

.fb-receipt-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-weight: 600;
  color: #4f46e5;
}

.dark .fb-receipt-id {
  color: #a5b4fc;
}

@media (max-width: 639.98px) {
  .fb-backdrop {
    align-items: flex-end;
    padding: 0.5rem;
  }
  .fb-dialog {
    padding: 1.15rem 1.05rem;
    border-radius: 1.1rem;
    max-height: calc(100vh - 1rem);
  }
  .fb-textarea,
  .fb-input {
    font-size: 1rem;
  }
}
</style>
