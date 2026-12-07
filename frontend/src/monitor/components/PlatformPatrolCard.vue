<script setup lang="ts">
import { computed, ref } from "vue";
import {
  buildPatrolRowActionHint,
  describeMonitorErrorCode,
} from "../monitorViewModel";
import {
  filterPatrolPlatforms,
  formatPatrolPlatformLabel,
  formatPatrolSourceLabel,
  formatPatrolStatusBadge,
  formatPatrolTierLabel,
  formatPatrolTimestamp,
  type PatrolSnapshot,
  type PatrolTierFilter,
} from "../patrolTypes";

const props = defineProps<{
  patrol: PatrolSnapshot | null;
  loading: boolean;
  unsupported: boolean;
  errorMessage: string;
}>();

const emit = defineEmits<{
  (e: "refresh"): void;
}>();

const tierFilter = ref<PatrolTierFilter>("all");

const filteredPlatforms = computed(() =>
  props.patrol ? filterPatrolPlatforms(props.patrol.platforms, tierFilter.value) : [],
);

const issueCount = computed(() =>
  props.patrol
    ? props.patrol.platforms.filter(
        (entry) => entry.status !== "PASS" && entry.status !== "SKIP",
      ).length
    : 0,
);

const headerBadge = computed<{ label: string; cls: string }>(() => {
  if (props.unsupported) {
    return { label: "旧版后端兼容", cls: "sp-badge--muted" };
  }
  if (props.errorMessage) {
    return { label: "拉取异常", cls: "sp-badge--warn" };
  }
  if (!props.patrol) {
    return { label: props.loading ? "加载中..." : "未加载", cls: "sp-badge--muted" };
  }
  if (!props.patrol.enabled) {
    return { label: "未配置快照", cls: "sp-badge--muted" };
  }
  if (!props.patrol.available) {
    return {
      label: props.patrol.load_error ? "快照校验失败" : "等待首轮巡检",
      cls: props.patrol.load_error ? "sp-badge--warn" : "sp-badge--muted",
    };
  }
  const s = props.patrol.summary;
  if (s.total === 0) {
    return { label: "0 平台记录", cls: "sp-badge--muted" };
  }
  if (s.fail > 0) {
    return { label: `${s.pass}/${s.total} 通过 · ${s.fail} 失败`, cls: "mon-badge--danger" };
  }
  if (props.patrol.stale || s.warn > 0 || s.sample_stale > 0) {
    return { label: `${s.pass}/${s.total} 通过`, cls: "sp-badge--warn" };
  }
  if (s.skip > 0) {
    return { label: `${s.pass}/${s.total} 通过（${s.skip} 跳过）`, cls: "sp-badge--saved" };
  }
  return { label: `${s.pass}/${s.total} 全部通过`, cls: "sp-badge--saved" };
});

function statusBadgeClass(tone: "ok" | "warn" | "danger" | "muted"): string {
  if (tone === "ok") return "sp-badge--saved";
  if (tone === "warn") return "sp-badge--warn";
  if (tone === "danger") return "mon-badge--danger";
  return "sp-badge--muted";
}
</script>

<template>
  <section
    class="mon-card"
    aria-label="平台能力持续巡检矩阵"
    data-testid="card-platform-patrol"
  >
    <div class="mon-card__header">
      <div class="mon-card__title-group">
        <h2 class="mon-card__title">平台能力持续巡检矩阵（只读）</h2>
        <span class="mon-card__subtitle">
          展示低频单次巡检与发版验收导入的各平台长期可用性快照（独立只读快照文件存储，不参与 /api/stats 实时计数）
        </span>
      </div>
      <div class="mon-yth-badges">
        <span
          class="sp-badge"
          :class="headerBadge.cls"
          data-testid="patrol-header-badge"
        >
          {{ headerBadge.label }}
        </span>
        <slot name="actions" />
        <button
          type="button"
          class="sp-btn sp-btn--ghost sp-btn--xs"
          :disabled="loading"
          data-testid="patrol-refresh-btn"
          @click="emit('refresh')"
        >
          {{ loading ? "刷新中..." : "刷新巡检" }}
        </button>
      </div>
    </div>

    <!-- Non-blocking refresh warning (preserves previously loaded matrix below) -->
    <div
      v-if="errorMessage && !unsupported"
      class="mon-yth-banner mon-yth-banner--warn"
      role="status"
      data-testid="patrol-error-banner"
    >
      <strong>巡检快照暂时不可用：</strong>
      <span>{{ errorMessage }}</span>
    </div>

    <!-- Graceful fallback notices -->
    <div
      v-if="unsupported"
      class="mon-empty-cell"
      data-testid="patrol-unsupported-state"
    >
      当前后端暂未提供 <code class="mon-mono">/api/monitor/patrol</code> 接口（兼容旧版部署，不影响核心监控）。
    </div>

    <div
      v-else-if="patrol && !patrol.enabled"
      class="mon-empty-cell"
      data-testid="patrol-disabled-state"
    >
      服务端尚未配置 <code class="mon-mono">DOKITOOL_PATROL_SNAPSHOT_PATH</code>；开启定时低频巡检或导入验收快照后，此处将持续展示各平台长期能力矩阵。
    </div>

    <div
      v-else-if="patrol && !patrol.available"
      class="mon-empty-cell"
      data-testid="patrol-unavailable-state"
    >
      <template v-if="patrol.load_error">
        巡检快照校验未通过（错误码：<code class="mon-mono">{{ patrol.load_error }}</code>），请检查巡检生成流程并重新原子写入。
      </template>
      <template v-else>
        已启用巡检快照目录，等待首轮低频巡检任务或 <code class="mon-mono">patrol.py --import-smoke</code> 写入快照。
      </template>
    </div>

    <!-- Active Patrol Capability Matrix -->
    <template v-else-if="patrol && patrol.available">
      <div
        v-if="patrol.stale"
        class="mon-yth-banner mon-yth-banner--warn"
        role="status"
        data-testid="patrol-stale-banner"
      >
        <strong>巡检快照已过期（超过 48 小时未更新）：</strong>
        <span>请检查低频巡检定时任务运行状态，避免依据过期能力状态做判断。</span>
      </div>

      <div class="mon-patrol-toolbar">
        <div class="mon-seg" role="tablist" aria-label="巡检平台分层筛选">
          <button
            type="button"
            role="tab"
            :aria-selected="tierFilter === 'all'"
            class="mon-seg__btn"
            :class="{ 'mon-seg__btn--active': tierFilter === 'all' }"
            data-testid="patrol-filter-all"
            @click="tierFilter = 'all'"
          >
            全部 ({{ patrol.platforms.length }})
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="tierFilter === 'tier_a'"
            class="mon-seg__btn"
            :class="{ 'mon-seg__btn--active': tierFilter === 'tier_a' }"
            data-testid="patrol-filter-tier-a"
            @click="tierFilter = 'tier_a'"
          >
            核心平台
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="tierFilter === 'tier_b'"
            class="mon-seg__btn"
            :class="{ 'mon-seg__btn--active': tierFilter === 'tier_b' }"
            data-testid="patrol-filter-tier-b"
            @click="tierFilter = 'tier_b'"
          >
            Tier-B 长尾
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="tierFilter === 'issues'"
            class="mon-seg__btn"
            :class="{ 'mon-seg__btn--active': tierFilter === 'issues' }"
            data-testid="patrol-filter-issues"
            @click="tierFilter = 'issues'"
          >
            异常/受限 ({{ issueCount }})
          </button>
        </div>

        <div class="mon-brand__meta mon-patrol-meta-strip" data-testid="patrol-meta-bar">
          <span>更新 {{ formatPatrolTimestamp(patrol.generated_at_utc) }}</span>
          <span v-if="patrol.target_host">站点 <code class="mon-mono">{{ patrol.target_host }}</code></span>
          <span>来源 {{ formatPatrolSourceLabel(patrol.source) }}</span>
          <span>
            通过 {{ patrol.summary.pass }} · 受限 {{ patrol.summary.warn }} · 失效 {{ patrol.summary.sample_stale }} · 失败 {{ patrol.summary.fail }} · 跳过 {{ patrol.summary.skip }}
          </span>
        </div>
      </div>

      <div class="mon-table-wrap">
        <table class="mon-table mon-table--patrol">
          <thead>
            <tr>
              <th>平台</th>
              <th>分层</th>
              <th>状态</th>
              <th>HTTP / 错误码</th>
              <th class="is-right">耗时</th>
              <th>最近验证 / 通过</th>
              <th class="is-right">连续失败</th>
              <th>说明与排查建议</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredPlatforms.length === 0">
              <td colspan="8" class="mon-empty-cell">
                {{ tierFilter === "issues" ? "当前全部平台巡检状态均正常" : "当前分层暂无巡检记录" }}
              </td>
            </tr>
            <tr
              v-for="row in filteredPlatforms"
              :key="row.id"
              data-testid="patrol-platform-row"
              :data-patrol-platform="row.id"
              :data-patrol-tier="row.tier"
            >
              <td>
                <strong>{{ formatPatrolPlatformLabel(row.id) }}</strong>
                <span class="mon-text-muted mon-mono"> ({{ row.id }})</span>
              </td>
              <td>
                <span class="sp-badge sp-badge--muted">
                  {{ formatPatrolTierLabel(row.tier) }}
                </span>
              </td>
              <td>
                <span
                  class="sp-badge"
                  :class="statusBadgeClass(formatPatrolStatusBadge(row.status).tone)"
                  :data-patrol-status="row.status"
                >
                  {{ formatPatrolStatusBadge(row.status).label }}
                </span>
              </td>
              <td
                class="mon-mono"
                :title="describeMonitorErrorCode(row.code)"
              >
                {{ row.http_status !== null ? row.http_status : "—" }} / {{ row.code }}
              </td>
              <td class="is-right mon-mono">{{ row.latency_ms }} ms</td>
              <td class="mon-mono">
                <div>{{ formatPatrolTimestamp(row.last_ok_at) }}</div>
                <div class="mon-patrol-sub">
                  验证 {{ formatPatrolTimestamp(row.last_verified_at) }} · {{ formatPatrolSourceLabel(row.source) }}
                </div>
              </td>
              <td
                class="is-right mon-mono"
                :class="row.consecutive_failures > 0 ? 'mon-text-danger' : 'mon-text-muted'"
              >
                {{ row.consecutive_failures }}
              </td>
              <td class="mon-text-muted">
                <div>{{ row.note || "—" }}</div>
                <div
                  v-if="buildPatrolRowActionHint(row)"
                  class="mon-patrol-hint"
                  data-testid="patrol-row-action-hint"
                >
                  {{ buildPatrolRowActionHint(row) }}
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </section>
</template>
