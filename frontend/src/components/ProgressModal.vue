<script setup>
import '../utils/extendedIconPaths'
import AppIcon from './AppIcon.vue'
import { useVideoStore } from '../stores/video'

defineProps({
  locale: { type: String, default: 'zh-CN' },
})

const videoStore = useVideoStore()
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div
        v-if="videoStore.showProgress"
        role="dialog"
        aria-modal="true"
        aria-labelledby="progress-modal-title"
        class="fixed inset-0 bg-black/50 backdrop-blur-sm z-[200] flex items-center justify-center"
      >
        <div class="bg-white dark:bg-slate-800 rounded-2xl p-8 max-w-sm w-full mx-4 text-center shadow-2xl">
          <div class="text-4xl mb-4" aria-hidden="true">
            <AppIcon class="fas fa-spinner fa-spin text-indigo-500"></AppIcon>
          </div>
          <h3 id="progress-modal-title" class="text-xl font-semibold mb-2">
            {{ videoStore.progressText || (locale === 'en' ? 'Download Progress' : '下载进度') }}
          </h3>
          <div
            role="progressbar"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="Math.max(0, Math.min(100, Math.round(Number(videoStore.progressPercent) || 0)))"
            class="w-full bg-gray-200 dark:bg-slate-600 rounded-full h-2 mb-4"
          >
            <div
              class="bg-indigo-500 h-2 rounded-full transition-all duration-300"
              :style="{ width: videoStore.progressPercent + '%' }"
            ></div>
          </div>
          <p class="text-sm text-gray-500 mb-4" aria-live="polite">{{ videoStore.progressStatus }}</p>
          <button
            v-if="videoStore.progressStatus"
            type="button"
            @click="videoStore.hideProgress"
            class="text-sm text-red-500 hover:text-red-700 transition-colors"
          >
            {{ locale === 'en' ? 'Cancel Download' : '取消下载' }}
          </button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.modal-enter-active,
.modal-leave-active {
  transition: opacity 0.3s ease;
}

.modal-enter-from,
.modal-leave-to {
  opacity: 0;
}
</style>
