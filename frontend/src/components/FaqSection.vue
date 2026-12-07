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
      { q: '解析和下载真的免费吗？需要注册或登录吗？', a: '完全免费，无需注册账号、登录平台或关注任何公众号。解析与下载过程不会收集你的账号信息或浏览器 Cookie，所有视频、图片和字幕均由浏览器直连原平台保存，不经过本站服务器存储或中转。请警惕仿冒本站的付费「高级解析」陷阱。' },
      { q: '哪些平台网页直接就能下？什么时候推荐安装 Chrome 扩展？', a: '抖音（含 4K 原画）、小红书、快手、Facebook、皮皮虾及各平台原图等公开作品，在手机和电脑浏览器里打开网页就能直接预览保存；如需在电脑端下载 YouTube 4K60 高清视频与双语字幕、B 站 1080P 高清、TikTok 或微博高清视频，推荐安装本站免费的 Chrome 官方扩展解锁完整画质。' },
      { q: '解析国内平台视频时下载很慢怎么办？', a: '如果你开启了全局代理，抖音、B站、小红书、快手、微博等国内平台的视频流量会被绕行至海外节点，下载速度可能下降 5～20 倍。建议在代理工具中切换为「规则分流（国内直连 / 海外走代理）」，即可直连高速下载国内视频。' },
      { q: '为什么有些视频无法解析？', a: '本站仅处理公开可访问的分享链接，私密作品、仅好友可见、付费会员或受版权/年龄限制的内容无法解析。此外部分平台会不定期调整防护策略，可能导致个别链接暂时失败，我们会持续维护跟进。' },
      { q: '下载的视频仍有水印怎么办？', a: '若个别作品保存后仍带有水印，可能是原平台近期更新了去水印策略，或作者在上传视频前已将水印压制在画面内；如属平台策略变化，我们会尽快更新适配。' }
    ]
  },
  'en': {
    badge: 'Help',
    title: 'FAQ',
    faqs: [
      { q: 'Is DokiTool really free? Do I need to sign up or log in?', a: 'Yes, it is completely free with no account registration or login required. We never collect your account credentials or browser cookies—videos, images, and subtitles are saved directly by your browser from the original platform without server storage or media relay. Beware of third-party paid "premium parsing" scams.' },
      { q: 'Which platforms work directly in the browser vs with the Chrome extension?', a: 'Public posts from Douyin (including 4K), Xiaohongshu, Kuaishou, Facebook, Pipixia, and photo albums work right in any mobile or desktop browser. For desktop downloads of YouTube 4K60 videos and bilingual subtitles, Bilibili 1080p HD, TikTok, or protected Weibo, Pinterest, and X streams, install our free official Chrome extension.' },
      { q: 'Why are downloads slow for Chinese platforms when using a proxy/VPN?', a: 'If global proxy mode is enabled, media traffic from domestic platforms (Douyin, Bilibili, Xiaohongshu, Kuaishou, Weibo, etc.) is detoured through overseas nodes, which can slow downloads by 5–20x. Switch your proxy client to rule-based split routing (direct for domestic CDNs, proxy for overseas platforms) for full speed.' },
      { q: 'Why can\'t some videos be parsed?', a: 'DokiTool only processes publicly accessible share links—private, followers-only, paywalled, age-restricted, or copyright-restricted content cannot be parsed. Platforms also change protection rules occasionally, which may cause temporary failures while we update.' },
      { q: 'What if the downloaded video still has a watermark?', a: 'If a watermark remains, either the creator baked it into the uploaded video or the platform recently updated its delivery rules. We maintain parsers continuously to handle platform changes.' }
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
