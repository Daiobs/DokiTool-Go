<script setup lang="ts">
import { onBeforeUnmount, ref, useAttrs } from 'vue'
import {
  ensureExtendedIcons,
  hasIconToken,
  iconForClass,
  onIconRegistryChange,
  type IconPath,
} from '../utils/iconPaths'

defineOptions({ inheritAttrs: false })
const attrs = useAttrs()
const registryTick = ref(0)
let unsubscribe: (() => void) | null = null

function resolveIcon(): IconPath | undefined {
  void registryTick.value
  const icon = iconForClass(attrs.class)
  if (!icon && typeof window !== 'undefined' && hasIconToken(attrs.class)) {
    if (!unsubscribe) {
      unsubscribe = onIconRegistryChange(() => {
        registryTick.value += 1
      })
    }
    void ensureExtendedIcons()
  }
  return icon
}

onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribe = null
})
// Resolve during render: Vue attrs update with the parent, but are not computed
// dependencies. This keeps theme, loading and status icons in sync with class.
</script>

<template>
  <i class="app-icon" v-bind="attrs" aria-hidden="true">
    <svg
      v-if="resolveIcon()"
      :viewBox="resolveIcon()!.viewBox"
      xmlns="http://www.w3.org/2000/svg"
      focusable="false"
      aria-hidden="true"
    >
      <path :d="resolveIcon()!.path" />
    </svg>
  </i>
</template>

<style>
.app-icon {
  display: inline-block;
  flex-shrink: 0;
  font-style: normal;
  line-height: 1;
  vertical-align: -0.125em;
}

.app-icon > svg {
  display: block;
  width: auto;
  height: 1em;
  overflow: visible;
  fill: currentColor;
}

.app-icon.fa-spin {
  animation: app-icon-spin 2s linear infinite;
}

@keyframes app-icon-spin {
  to { transform: rotate(360deg); }
}
</style>
