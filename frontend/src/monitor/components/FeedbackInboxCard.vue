<script setup lang="ts">
import { computed, ref } from "vue";
import { formatBytesCompact } from "../statsTypes";
import {
  formatFeedbackPageLabel,
  formatFeedbackTimestamp,
  type FeedbackInboxSnapshot,
} from "../feedbackTypes";

const props = defineProps<{
  inbox: FeedbackInboxSnapshot | null;
  loading: boolean;
  unsupported: boolean;
  errorMessage: string;
  screenshotUrls: Record<string, string>;
  screenshotLoadingIds: Record<string, boolean>;
  screenshotErrors: Record<string, string>;
}>();

const emit = defineEmits<{
  (e: "refresh"): void;
  (e: "load-screenshot", id: string): void;
  (e: "copy-contact", contact: string): void;
}>();

const expandedScreenshots = ref<Record<string, boolean>>({});
const copiedId = ref<string>("");

const headerBadge = computed<{ label: string; cls: string }>(() => {
  if (props.unsupported) {
    return { label: "旧版后端兼容", cls: "sp-badge--muted" };
  }
  if (props.errorMessage) {
    return { label: "拉取异常", cls: "sp-badge--warn" };
  }
  if (!props.inbox) {
    return { label: props.loading ? "加载中..." : "未加载", cls: "sp-badge--muted" };
  }
  if (!props.inbox.enabled) {
    return { label: "未启用落盘", cls: "sp-badge--muted" };
  }
  if (props.inbox.total === 0) {
    return { label: "0 条待查看", cls: "sp-badge--muted" };
  }
  return {
    label: `共 ${props.inbox.total} 条（含图 ${props.inbox.with_screenshot}）`,
    cls: "sp-badge--accent",
  };
});

function toggleScreenshot(id: string) {
  if (expandedScreenshots.value[id]) {
    expandedScreenshots.value = { ...expandedScreenshots.value, [id]: false };
    return;
  }
  expandedScreenshots.value = { ...expandedScreenshots.value, [id]: true };
  if (!props.screenshotUrls[id] && !props.screenshotLoadingIds[id]) {
    emit("load-screenshot", id);
  }
}

function handleCopyContact(id: string, contact: string) {
  emit("copy-contact", contact);
  copiedId.value = id;
  setTimeout(() => {
    if (copiedId.value === id) copiedId.value = "";
  }, 1800);
}
</script>

<template>
  <section
    class="mon-card"
    aria-label="用户问题反馈"
    data-testid="card-feedback-inbox"
  >
    <div class="mon-card__header">
      <div class="mon-card__title-group">
        <h2 class="mon-card__title">用户问题反馈（只读）</h2>
        <span class="mon-card__subtitle">
          仅 Owner 凭据可查，自动剥离截图 EXIF 且最长留存
          {{ inbox?.retention_days ?? 30 }} 天后自动清理（不存 Cookie / IP，不污染 /api/stats 解析统计）
        </span>
      </div>
      <div class="mon-yth-badges">
        <span
          class="sp-badge"
          :class="headerBadge.cls"
          data-testid="feedback-header-badge"
        >
          {{ headerBadge.label }}
        </span>
        <button
          type="button"
          class="sp-btn sp-btn--ghost sp-btn--xs"
          :disabled="loading"
          data-testid="feedback-refresh-btn"
          @click="emit('refresh')"
        >
          {{ loading ? "刷新中..." : "刷新反馈" }}
        </button>
      </div>
    </div>

    <div
      v-if="errorMessage && !unsupported"
      class="mon-yth-banner mon-yth-banner--warn"
      role="status"
      data-testid="feedback-error-banner"
    >
      <strong>反馈列表暂时不可用：</strong>
      <span>{{ errorMessage }}</span>
    </div>

    <div
      v-if="unsupported"
      class="mon-empty-cell"
      data-testid="feedback-unsupported-state"
    >
      当前后端暂未提供 <code class="mon-mono">/api/monitor/feedback</code> 接口（兼容旧版部署，不影响核心监控）。
    </div>

    <div
      v-else-if="inbox && !inbox.enabled"
      class="mon-empty-cell"
      data-testid="feedback-disabled-state"
    >
      服务端尚未配置 <code class="mon-mono">DOKITOOL_FEEDBACK_DIR</code>；配置目录（推荐 <code class="mon-mono">/var/lib/dokitool/feedback</code>）后即可在此只读查阅用户提交的问题反馈与截图。
    </div>

    <template v-else-if="inbox && inbox.enabled">
      <div class="mon-fb-summary" data-testid="feedback-storage-summary">
        <span>保留周期：<strong>{{ inbox.retention_days }} 天</strong>自动清理</span>
        <span>
          容量占用：<strong class="mon-mono">{{ formatBytesCompact(inbox.used_bytes) }} / {{ formatBytesCompact(inbox.max_bytes) }}</strong>
        </span>
        <span>
          条数上限：<strong class="mon-mono">{{ inbox.total }} / {{ inbox.max_items }}</strong>
        </span>
      </div>

      <div
        v-if="inbox.items.length === 0"
        class="mon-empty-cell"
        data-testid="feedback-empty-state"
      >
        最近 {{ inbox.retention_days }} 天内暂无用户提交的问题反馈。
      </div>

      <ul v-else class="mon-fb-list" data-testid="feedback-item-list">
        <li
          v-for="item in inbox.items"
          :key="item.id"
          class="mon-fb-item"
          data-testid="feedback-item"
          :data-feedback-id="item.id"
        >
          <div class="mon-fb-item__head">
            <div class="mon-fb-item__meta">
              <code class="mon-mono mon-fb-item__id">{{ item.id }}</code>
              <span class="mon-fb-item__time">{{ formatFeedbackTimestamp(item.created_at) }}</span>
              <span v-if="item.page" class="sp-badge sp-badge--muted">
                {{ formatFeedbackPageLabel(item.page) }}
              </span>
              <span v-if="item.locale" class="sp-badge sp-badge--muted">
                {{ item.locale }}
              </span>
            </div>
            <span class="mon-fb-item__expires mon-text-muted">
              到期：{{ formatFeedbackTimestamp(item.expires_at) }}
            </span>
          </div>

          <p class="mon-fb-item__desc" data-testid="feedback-item-desc">{{ item.description }}</p>

          <div class="mon-fb-item__footer">
            <div v-if="item.contact" class="mon-fb-contact" data-testid="feedback-item-contact">
              <span class="mon-text-muted">联系方式：</span>
              <span class="mon-mono">{{ item.contact }}</span>
              <button
                type="button"
                class="sp-btn sp-btn--ghost sp-btn--xs"
                data-testid="feedback-copy-contact-btn"
                @click="handleCopyContact(item.id, item.contact)"
              >
                {{ copiedId === item.id ? "已复制" : "复制" }}
              </button>
            </div>
            <span v-else class="mon-text-muted mon-fb-contact">未留联系方式</span>

            <button
              v-if="item.has_screenshot && item.screenshot"
              type="button"
              class="sp-btn sp-btn--secondary sp-btn--xs"
              data-testid="feedback-screenshot-toggle-btn"
              :disabled="Boolean(screenshotLoadingIds[item.id])"
              @click="toggleScreenshot(item.id)"
            >
              <template v-if="screenshotLoadingIds[item.id]">加载截图中...</template>
              <template v-else-if="expandedScreenshots[item.id]">收起截图</template>
              <template v-else>
                查看截图（{{ item.screenshot.ext.toUpperCase() }} · {{ item.screenshot.width }}×{{ item.screenshot.height }} · {{ formatBytesCompact(item.screenshot.size_bytes) }}）
              </template>
            </button>
          </div>

          <div
            v-if="item.has_screenshot && expandedScreenshots[item.id]"
            class="mon-fb-shot-box"
            data-testid="feedback-screenshot-panel"
          >
            <p
              v-if="screenshotErrors[item.id]"
              class="mon-fb-shot-err"
              role="status"
              data-testid="feedback-screenshot-error"
            >
              {{ screenshotErrors[item.id] }}
            </p>
            <img
              v-else-if="screenshotUrls[item.id]"
              :src="screenshotUrls[item.id]"
              :alt="`反馈 ${item.id} 截图`"
              class="mon-fb-shot-img"
              data-testid="feedback-screenshot-img"
            />
            <span v-else class="mon-text-muted">正在鉴权加载已脱敏截图…</span>
          </div>
        </li>
      </ul>
    </template>
  </section>
</template>
