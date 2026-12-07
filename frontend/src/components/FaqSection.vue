<script setup>
import AppIcon from './AppIcon.vue'
import { ref } from 'vue'
import { FAQ_CONTENT } from '../seo/faqData'

defineProps({
  locale: String
})

const getContent = (locale) => FAQ_CONTENT[locale] || FAQ_CONTENT['zh-CN']

const openIndex = ref(null)

const toggle = (idx) => {
  openIndex.value = openIndex.value === idx ? null : idx
}
</script>

<template>
  <section id="faq" class="mb-16 scroll-mt-16 sm:scroll-mt-18">
    <div class="text-center mb-10">
      <span class="inline-block px-3 py-1 rounded-full bg-purple-100 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400 text-sm mb-4">
        {{ getContent(locale).badge }}
      </span>
      <h3 class="text-3xl font-bold">{{ getContent(locale).title }}</h3>
    </div>

    <div class="max-w-3xl mx-auto space-y-4">
      <div v-for="(faq, idx) in getContent(locale).faqs" :key="idx"
           class="bg-white dark:bg-slate-800 rounded-2xl overflow-hidden shadow-lg">
        <button
          :id="`faq-trigger-${idx}`"
          type="button"
          :aria-expanded="openIndex === idx ? 'true' : 'false'"
          :aria-controls="`faq-panel-${idx}`"
          @click="toggle(idx)"
          class="w-full px-6 py-4 text-left font-medium flex items-center justify-between hover:bg-gray-50 dark:hover:bg-slate-700/50 transition-colors"
        >
          <span>{{ faq.q }}</span>
          <AppIcon :class="['fas', openIndex === idx ? 'fa-chevron-up' : 'fa-chevron-down', 'text-gray-400']"></AppIcon>
        </button>
        <div
          :id="`faq-panel-${idx}`"
          role="region"
          :aria-labelledby="`faq-trigger-${idx}`"
          v-show="openIndex === idx"
          class="px-6 pb-4 text-gray-600 dark:text-gray-400 text-sm"
        >
          {{ faq.a }}
        </div>
      </div>
    </div>
  </section>
</template>
