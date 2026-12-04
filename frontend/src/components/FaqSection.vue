<script setup>
import AppIcon from './AppIcon.vue'
import { ref } from 'vue'

defineProps({
  locale: String
})

const content = {
  'zh-CN': {
    badge: '帮助',
    title: '常见问题',
    faqs: [
      { q: '为什么有些视频无法解析？', a: '部分平台会更新防护策略，可能导致暂时失败，我们会持续维护。受版权限制的内容也可能无法解析。' },
      { q: '下载的视频仍有水印怎么办？', a: '若仍有水印，可能是平台策略变化导致去水印逻辑需更新，欢迎反馈以便我们尽快处理。' },
      { q: '解析国内平台视频时下载很慢怎么办？', a: '如果你开启了全局代理，抖音、B站、小红书、快手、微博等国内平台的视频流量会被绕行至海外节点，下载速度可能下降 5～20 倍。建议在代理工具中切换为「规则分流（国内直连 / 海外走代理）」，即可直连高速下载国内视频。' },
      { q: '需要登录账号或上传 Cookie 吗？媒体会经过服务器中转吗？', a: '不需要登录，也不读取或上传任何平台 Cookie。DokiTool 服务端仅解析公开链接结构，所有视频、图片与字幕均由你的浏览器或 Chrome 官方扩展直连上游 CDN 下载，零服务端媒体中转。' },
      { q: '哪些平台直接网页就能下载，哪些推荐安装 Chrome 官方扩展？', a: '抖音、快手、小红书、Pinterest、X、Instagram、皮皮虾等公开作品在纯网页端即可直接预览保存；如需 YouTube 4K60 无损合流与双语字幕、TikTok 零 Cookie 协同解析、B 站/Instagram DASH 合流、Pinterest/X 自适应 HLS 无损 MP4 封装或微博防盗链直下，建议安装本站免费的 Chrome MV3 官方扩展。' },
      { q: '解析和下载是否收费？', a: '本站服务免费。请警惕声称「高级解析」的收费陷阱。' }
    ]
  },
  'en': {
    badge: 'Help',
    title: 'FAQ',
    faqs: [
      { q: 'Why can\'t some videos be parsed?', a: 'Some platforms update their protection mechanisms, causing temporary failures. We maintain continuously. Copyrighted content may also not be parseable.' },
      { q: 'What if the downloaded video still has a watermark?', a: 'If a watermark remains, the platform may have changed its strategy. Please report it so we can update the logic.' },
      { q: 'Why are downloads slow for Chinese platforms when using a proxy/VPN?', a: 'If global proxy mode is enabled, media traffic from domestic platforms (Douyin, Bilibili, Xiaohongshu, Kuaishou, Weibo, etc.) is detoured through overseas nodes, which can slow downloads by 5–20x. Switch your proxy client to rule-based split routing (direct for domestic CDNs, proxy for overseas platforms) for full speed.' },
      { q: 'Does DokiTool require login/cookies or proxy media through servers?', a: 'No login or site cookies are read or uploaded. The server only parses public share links into structured metadata; all videos, images, and subtitles are fetched directly from upstream CDNs by your browser or the official Chrome extension with zero server media proxying.' },
      { q: 'Which platforms work directly in the web app vs with the Chrome extension?', a: 'Public posts from Douyin, Kuaishou, Xiaohongshu, Pinterest, X, Instagram, and Pipixia can be previewed and downloaded directly in the web app. Install the free zero-cookie Chrome MV3 extension for YouTube 4K60 lossless muxing and bilingual subtitles, TikTok cooperative parsing, Bilibili/Instagram DASH muxing, Pinterest/X adaptive HLS lossless MP4 remuxing, and referer-protected Weibo downloads.' },
      { q: 'Is parsing and downloading free?', a: 'Our service is completely free. Beware of paid "premium parsing" scams.' }
    ]
  }
}

const getContent = (locale) => content[locale] || content['zh-CN']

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
