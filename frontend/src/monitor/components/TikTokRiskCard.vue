<script setup lang="ts">
import { computed } from "vue";
import type { TikTokRiskStatsSnapshot } from "../statsTypes";
import { buildTikTokRiskViewModel } from "../monitorViewModel";

const props = defineProps<{
  tiktok: TikTokRiskStatsSnapshot;
}>();

const vm = computed(() => buildTikTokRiskViewModel(props.tiktok));

function headerBadgeToneClass(tone: "ok" | "warn" | "danger" | "muted"): string {
  if (tone === "ok") return "sp-badge--saved";
  if (tone === "warn") return "sp-badge--warn";
  if (tone === "danger") return "mon-badge--danger";
  return "sp-badge--muted";
}

function statToneClass(tone: "ok" | "warn" | "danger" | "muted"): string {
  if (tone === "danger") return "mon-yth-stat--danger";
  if (tone === "warn") return "mon-yth-stat--warn";
  return "";
}

function valueToneTextClass(tone: "ok" | "warn" | "danger" | "muted"): string {
  if (tone === "danger") return "mon-text-danger";
  if (tone === "warn") return "mon-text-warn";
  if (tone === "ok") return "mon-text-ok";
  return "";
}
</script>

<template>
  <section
    class="mon-card"
    aria-label="TikTok 出口与风控遥测"
    data-testid="card-tiktok-risk"
  >
    <div class="mon-card__header">
      <div class="mon-card__title-group">
        <h2 class="mon-card__title">TikTok 出口与风控遥测（只读）</h2>
        <span class="mon-card__subtitle">
          被动展示服务端 TikTok 传输模式、Hydration 抓取、302 直链探测与 Route C+（/api/tiktok/finalize）协作收口累计计数（不含任何代理地址或凭据）
        </span>
      </div>
      <div class="mon-yth-badges">
        <span
          class="sp-badge"
          :class="headerBadgeToneClass(vm.statusTone)"
          data-testid="tiktok-status-badge"
        >
          {{ vm.statusLabel }}
        </span>
        <span
          class="sp-badge mon-yth-variant-badge"
          :class="vm.transportMode !== 'standard' ? 'sp-badge--accent' : 'sp-badge--muted'"
          data-testid="tiktok-transport-badge"
        >
          {{ vm.transportLabel }}
        </span>
      </div>
    </div>

    <div v-if="vm.wafBlocked > 0" class="mon-yth-banners">
      <div
        class="mon-yth-banner"
        :class="
          vm.isKnownEgressRestricted
            ? 'mon-yth-banner--info'
            : vm.statusTone === 'danger'
              ? 'mon-yth-banner--danger'
              : 'mon-yth-banner--warn'
        "
        role="status"
        data-testid="tiktok-waf-banner"
      >
        <template v-if="vm.isKnownEgressRestricted">
          <strong>已知出口受限（未配置 TikTok 专用代理）：</strong>
          <span>
            本次启动直连抓取触发 WAF 拦截 {{ vm.wafBlocked }} 次（Hydration 成功 {{ vm.hydrationOk }} 次）；客户端可通过 Chrome 官方扩展 Route C+ 协作完成解析，不计入主站故障告警。
          </span>
        </template>
        <template v-else>
          <strong>检测到 TikTok 代理出口 WAF 拦截：</strong>
          <span>
            本次启动累计触发 WAF 拦截 {{ vm.wafBlocked }} 次（Hydration 成功 {{ vm.hydrationOk }} 次，成功率 {{ vm.hydrationSuccessRateText }}）。
          </span>
        </template>
      </div>
    </div>

    <div class="mon-yth-status-grid mon-yth-status-grid--4">
      <div class="mon-yth-item" :class="`mon-yth-item--${vm.proxyConfigured ? 'ok' : 'muted'}`" data-tiktok-field="proxy_configured">
        <div class="mon-yth-item__head">
          <span class="mon-yth-item__label">专用出口代理</span>
          <span class="mon-yth-pill" :class="vm.proxyConfigured ? 'mon-yth-pill--ok' : 'mon-yth-pill--muted'">
            {{ vm.proxyConfigured ? "已配置" : "未配置" }}
          </span>
        </div>
        <span class="mon-yth-item__key">proxy_configured</span>
      </div>

      <div class="mon-yth-item" :class="`mon-yth-item--${vm.transportTone}`" data-tiktok-field="transport_mode">
        <div class="mon-yth-item__head">
          <span class="mon-yth-item__label">当前传输栈</span>
          <span class="mon-yth-pill" :class="`mon-yth-pill--${vm.transportTone}`">
            {{ vm.transportMode }}
          </span>
        </div>
        <span class="mon-yth-item__key">transport_mode</span>
      </div>

      <div class="mon-yth-item" :class="`mon-yth-item--${vm.hydrationRateTone}`" data-tiktok-field="hydration_rate">
        <div class="mon-yth-item__head">
          <span class="mon-yth-item__label">Hydration 成功率</span>
          <span class="mon-yth-pill" :class="`mon-yth-pill--${vm.hydrationRateTone}`">
            {{ vm.hydrationSuccessRateText }}
          </span>
        </div>
        <span class="mon-yth-item__sub">样本总数 {{ vm.hydrationTotal }}</span>
      </div>

      <div class="mon-yth-item" :class="`mon-yth-item--${vm.play302RateTone}`" data-tiktok-field="play_302_rate">
        <div class="mon-yth-item__head">
          <span class="mon-yth-item__label">Play 302 成功率</span>
          <span class="mon-yth-pill" :class="`mon-yth-pill--${vm.play302RateTone}`">
            {{ vm.play302SuccessRateText }}
          </span>
        </div>
        <span class="mon-yth-item__sub">样本总数 {{ vm.play302Total }}</span>
      </div>
    </div>

    <div
      class="mon-tk-body-grid"
      :class="vm.hasFinalizeTelemetry ? 'mon-tk-body-grid--3' : 'mon-tk-body-grid--2'"
    >
      <div class="mon-yth-panel">
        <div class="mon-yth-panel__head">
          <h3 class="mon-yth-panel__title">页面 Hydration 抓取统计</h3>
          <span class="sp-badge sp-badge--muted">成功率 {{ vm.hydrationSuccessRateText }}</span>
        </div>
        <div class="mon-yth-metrics-grid mon-yth-metrics-grid--3">
          <div class="mon-yth-stat" data-tiktok-counter="hydration_ok">
            <span class="mon-yth-stat__label">抓取成功</span>
            <span class="mon-yth-stat__value mon-text-ok">{{ vm.hydrationOk }}</span>
            <span class="mon-yth-stat__sub">hydration_ok</span>
          </div>
          <div
            class="mon-yth-stat"
            :class="statToneClass(vm.wafTone)"
            data-tiktok-counter="waf_blocked"
          >
            <span class="mon-yth-stat__label">WAF 拦截</span>
            <span class="mon-yth-stat__value" :class="valueToneTextClass(vm.wafTone)">{{ vm.wafBlocked }}</span>
            <span class="mon-yth-stat__sub">waf_blocked</span>
          </div>
          <div class="mon-yth-stat" data-tiktok-counter="content_not_found">
            <span class="mon-yth-stat__label">内容不存在</span>
            <span class="mon-yth-stat__value">{{ vm.contentNotFound }}</span>
            <span class="mon-yth-stat__sub">content_not_found</span>
          </div>
        </div>
      </div>

      <div class="mon-yth-panel">
        <div class="mon-yth-panel__head">
          <h3 class="mon-yth-panel__title">Play 302 重定向直链统计</h3>
          <span class="sp-badge sp-badge--muted">成功率 {{ vm.play302SuccessRateText }}</span>
        </div>
        <div class="mon-yth-metrics-grid mon-yth-metrics-grid--2">
          <div class="mon-yth-stat" data-tiktok-counter="play_302_ok">
            <span class="mon-yth-stat__label">302 成功</span>
            <span class="mon-yth-stat__value mon-text-ok">{{ vm.play302Ok }}</span>
            <span class="mon-yth-stat__sub">play_302_ok</span>
          </div>
          <div
            class="mon-yth-stat"
            :class="statToneClass(vm.play302FailTone)"
            data-tiktok-counter="play_302_failed"
          >
            <span class="mon-yth-stat__label">302 失败</span>
            <span class="mon-yth-stat__value" :class="valueToneTextClass(vm.play302FailTone)">{{ vm.play302Failed }}</span>
            <span class="mon-yth-stat__sub">play_302_failed</span>
          </div>
        </div>
      </div>

      <div v-if="vm.hasFinalizeTelemetry" class="mon-yth-panel" data-testid="tiktok-finalize-panel">
        <div class="mon-yth-panel__head">
          <h3 class="mon-yth-panel__title" title="Route C+ 扩展协作收口（/api/tiktok/finalize）">
            Route C+ 扩展协作收口
          </h3>
          <span class="sp-badge" :class="headerBadgeToneClass(vm.finalizeRateTone)">成功率 {{ vm.finalizeSuccessRateText }}</span>
        </div>
        <div class="mon-yth-metrics-grid mon-yth-metrics-grid--2">
          <div class="mon-yth-stat" data-tiktok-counter="finalize_ok">
            <span class="mon-yth-stat__label">收口成功</span>
            <span class="mon-yth-stat__value mon-text-ok">{{ vm.finalizeOk }}</span>
            <span class="mon-yth-stat__sub">finalize_ok</span>
          </div>
          <div
            class="mon-yth-stat"
            :class="statToneClass(vm.finalizeFailTone)"
            data-tiktok-counter="finalize_failed"
          >
            <span class="mon-yth-stat__label">收口拒绝/失败</span>
            <span class="mon-yth-stat__value" :class="valueToneTextClass(vm.finalizeFailTone)">{{ vm.finalizeFailed }}</span>
            <span class="mon-yth-stat__sub">finalize_failed</span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
