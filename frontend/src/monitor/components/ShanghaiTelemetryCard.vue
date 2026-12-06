<script setup lang="ts">
import { computed, ref } from "vue";
import type { ShanghaiStatsSnapshot } from "../statsTypes";
import {
  SHANGHAI_TELEMETRY_SCOPES,
  buildShanghaiTelemetryViewModel,
  type ShanghaiTelemetryScope,
} from "../monitorViewModel";

const props = defineProps<{
  shanghai: ShanghaiStatsSnapshot;
  primaryVersion?: string;
}>();

const activeScope = ref<ShanghaiTelemetryScope>("total");
const vm = computed(() =>
  buildShanghaiTelemetryViewModel(
    props.shanghai,
    activeScope.value,
    props.primaryVersion,
  ),
);

function barToneClass(ratioPct: number | null): string {
  if (ratioPct === null) return "";
  if (ratioPct >= 70) return "mon-bar-fill--ok";
  if (ratioPct >= 40) return "mon-bar-fill--warn";
  return "mon-bar-fill--danger";
}
</script>

<template>
  <section
    class="mon-card"
    aria-label="上海出口细分遥测"
    data-testid="card-shanghai-telemetry"
  >
    <div class="mon-card__header">
      <div class="mon-card__title-group">
        <h2 class="mon-card__title">上海出口细分遥测（只读）</h2>
        <span class="mon-card__subtitle">
          低基数回退原因分布（7 类闭集）、分阶段耗时（远程等待 / 校验 / DNS / 总耗时）与校验器 DNS 缓存命中率
        </span>
      </div>

      <div
        class="mon-seg"
        role="tablist"
        aria-label="上海出口遥测维度"
        data-testid="shanghai-telemetry-scope-tabs"
      >
        <button
          v-for="opt in SHANGHAI_TELEMETRY_SCOPES"
          :key="opt.key"
          type="button"
          role="tab"
          :aria-selected="activeScope === opt.key"
          class="mon-seg__btn"
          :class="{ 'mon-seg__btn--active': activeScope === opt.key }"
          :data-testid="`shanghai-scope-${opt.key}`"
          @click="activeScope = opt.key"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <div
      v-if="vm.workerVersions.length > 0"
      class="mon-sh-versions-strip"
      data-testid="shanghai-worker-versions"
    >
      <span class="mon-sh-versions-strip__label">在线节点版本分布</span>
      <div class="mon-sh-versions-strip__list">
        <span
          v-for="ver in vm.workerVersions"
          :key="ver.version"
          class="mon-sh-version-chip mon-mono"
          :class="
            ver.alignment === 'split' || ver.alignment === 'unknown'
              ? 'mon-sh-version-chip--warn'
              : ver.alignment === 'match'
                ? 'mon-sh-version-chip--ok'
                : 'mon-sh-version-chip--info'
          "
          :title="
            ver.alignment === 'independent'
              ? `构建版本 ${ver.version}（所有上海节点一致，与东京独立发版不同步，属正常状态不告警） · ${ver.connectedNodes} 节点 · 空闲 ${ver.waitingWorkers} · 在途 ${ver.pendingTasks}`
              : `构建版本 ${ver.version} · ${ver.connectedNodes} 节点 · 空闲 ${ver.waitingWorkers} · 在途 ${ver.pendingTasks}`
          "
          :data-shanghai-version="ver.version"
          :data-version-alignment="ver.alignment"
        >
          <strong>{{ ver.displayVersion }}</strong>
          <span class="mon-sh-version-chip__sep" aria-hidden="true">·</span>
          <span>{{ ver.connectedNodes }} 节点</span>
          <span class="mon-sh-version-chip__sep" aria-hidden="true">·</span>
          <span class="mon-text-muted">空闲 {{ ver.waitingWorkers }} / 在途 {{ ver.pendingTasks }}</span>
          <span v-if="ver.alignment === 'split'" class="mon-sh-version-chip__tag">多版本分裂</span>
          <span v-else-if="ver.alignment === 'unknown'" class="mon-sh-version-chip__tag">未知版本</span>
          <span v-else-if="ver.alignment === 'match'" class="mon-sh-version-chip__tag">与东京对齐</span>
          <span v-else class="mon-sh-version-chip__tag">与东京独立</span>
        </span>
      </div>
    </div>

    <div v-if="!vm.hasDetailedTelemetry" class="mon-yth-banners">
      <div
        class="mon-yth-banner"
        role="status"
        data-testid="shanghai-telemetry-legacy-note"
      >
        <span>
          当前快照未包含细分回退原因或分阶段耗时字段（可能为旧版后端），基础命中/回退计数已在上方 KPI 卡展示。
        </span>
      </div>
    </div>

    <template v-else>
      <div class="mon-yth-body-grid mon-yth-body-grid--even">
        <!-- Left Panel: 7 Low-Cardinality Fallback Reasons -->
        <div class="mon-yth-panel" data-testid="shanghai-fallback-reasons-panel">
          <div class="mon-yth-panel__head">
            <h3 class="mon-yth-panel__title">回退原因分布（闭集 7 类）</h3>
            <span class="sp-badge sp-badge--muted">
              命中 {{ vm.hits }} · 回退 {{ vm.fallbacks }} · 取消 {{ vm.canceled }}
            </span>
          </div>
          <div class="mon-yth-metrics-grid mon-yth-metrics-grid--7-bento">
            <div
              v-for="row in vm.fallbackReasons"
              :key="row.key"
              class="mon-yth-stat"
              :class="row.count > 0 ? 'mon-yth-stat--warn' : ''"
              :data-shanghai-reason="row.key"
            >
              <span class="mon-yth-stat__label">{{ row.label }}</span>
              <span
                class="mon-yth-stat__value"
                :class="row.count > 0 ? 'mon-text-warn' : ''"
              >
                {{ row.count }}
              </span>
              <span class="mon-yth-stat__sub">{{ row.key }}</span>
            </div>
          </div>

          <div
            class="mon-yth-lru-usage mon-yth-lru-usage--foot"
            data-testid="shanghai-hit-rate-box"
          >
            <div class="mon-yth-lru-top">
              <span class="mon-yth-lru-label">上海节点直连命中率</span>
              <span class="mon-yth-lru-nums">
                命中 {{ vm.hits }} / 回退 {{ vm.fallbacks }}（{{ vm.hitRateText }}）
              </span>
            </div>
            <svg
              class="mon-pool-bar-svg"
              viewBox="0 0 100 8"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <rect
                class="mon-bar-track"
                x="0"
                y="0"
                width="100"
                height="8"
                rx="4"
              />
              <rect
                class="mon-bar-fill"
                :class="barToneClass(vm.hitRatioPct)"
                x="0"
                y="0"
                :width="vm.hitRatioPct ?? 0"
                height="8"
                rx="4"
              />
            </svg>
            <div class="mon-kpi__meta mon-sh-dns-extra">
              <span>累计调度 {{ vm.totalDispatched }}</span>
              <span :class="vm.fallbacks > 0 ? 'mon-text-warn' : ''">
                回退率 {{ vm.fallbackRateText }}
              </span>
              <span>客户端取消 {{ vm.canceled }}</span>
            </div>
          </div>
        </div>

        <!-- Right Panel: Per-Stage Latencies & Validator DNS Cache -->
        <div class="mon-yth-panel" data-testid="shanghai-stage-latency-panel">
          <div class="mon-yth-panel__head">
            <h3 class="mon-yth-panel__title">分阶段耗时 &amp; DNS 缓存</h3>
            <span class="sp-badge sp-badge--muted">
              DNS 命中率 {{ vm.dnsHitRateText }}
            </span>
          </div>

          <div class="mon-yth-metrics-grid mon-yth-metrics-grid--2">
            <div
              v-for="stage in vm.stageLatencies"
              :key="stage.key"
              class="mon-yth-stat"
              :data-shanghai-stage="stage.key"
            >
              <span class="mon-yth-stat__label">{{ stage.label }}</span>
              <span class="mon-yth-stat__value">{{ stage.avgText }}</span>
              <span class="mon-yth-stat__sub">
                最大 {{ stage.maxText }} · 样本 {{ stage.count }}
              </span>
            </div>
          </div>

          <div class="mon-yth-lru-usage mon-yth-lru-usage--foot" data-testid="shanghai-dns-cache-box">
            <div class="mon-yth-lru-top">
              <span class="mon-yth-lru-label">校验器公共域 DNS 缓存</span>
              <span class="mon-yth-lru-nums">
                命中 {{ vm.dnsCacheHits }} / 未命中 {{ vm.dnsCacheMisses }}（{{ vm.dnsHitRateText }}）
              </span>
            </div>
            <svg
              class="mon-pool-bar-svg"
              viewBox="0 0 100 8"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <rect
                class="mon-bar-track"
                x="0"
                y="0"
                width="100"
                height="8"
                rx="4"
              />
              <rect
                class="mon-bar-fill"
                :class="barToneClass(vm.dnsHitRatioPct)"
                x="0"
                y="0"
                :width="vm.dnsHitRatioPct ?? 0"
                height="8"
                rx="4"
              />
            </svg>
            <div class="mon-kpi__meta mon-sh-dns-extra" data-testid="shanghai-dns-errors">
              <span :class="vm.dnsHostTimeouts > 0 ? 'mon-text-warn' : ''">
                DNS 超时 {{ vm.dnsHostTimeouts }}
              </span>
              <span :class="vm.dnsHostErrors > 0 ? 'mon-text-warn' : ''">
                DNS 错误 {{ vm.dnsHostErrors }}
              </span>
              <span :class="vm.dnsNonPublicRejected > 0 ? 'mon-text-danger' : ''">
                非公网拦截 {{ vm.dnsNonPublicRejected }}
              </span>
            </div>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>
