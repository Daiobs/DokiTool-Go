<script setup>
defineProps({
  locale: String
})

const content = {
  'zh-CN': {
    badge: '三步搞定',
    title: '使用教程',
    steps: [
      { title: '复制分享链接', body: '在抖音、小红书、B站、YouTube 等平台打开公开作品，点击分享并复制链接（整段分享口令也可直接复制）。', icon: 'fa-copy' },
      { title: '粘贴并开始解析', body: '将链接或口令粘贴到上方输入框，系统自动提取链接并识别平台，点击「开始解析」即可。', icon: 'fa-paste' },
      { title: '预览并免费保存', body: '解析完成后在线预览并免费下载无水印视频、原图集或字幕；电脑端下 YouTube 4K 或 B 站高清可按需安装免费扩展。', icon: 'fa-download' }
    ]
  },
  'en': {
    badge: '3 Steps',
    title: 'How to Use',
    steps: [
      { title: 'Copy Share Link', body: 'Open any public post on YouTube, TikTok, Douyin, Xiaohongshu, etc., and copy the share link or full share text.', icon: 'fa-copy' },
      { title: 'Paste & Parse', body: 'Paste it into the box above—we extract the link and detect the platform automatically—then click "Start Parsing".', icon: 'fa-paste' },
      { title: 'Preview & Save Free', body: 'Preview and save clean videos, photo albums, or subtitles for free. Install the free Chrome extension on desktop for YouTube 4K60 or Bilibili 1080p.', icon: 'fa-download' }
    ]
  }
}

const getContent = (locale) => content[locale] || content['zh-CN']

const iconPaths = {
  'fa-copy': 'M9 9h11v12H9z M15 9V3H4v12h5',
  'fa-paste': 'M9 5H5v16h14V5h-4 M9 3h6v4H9z M8 12h8 M8 16h6',
  'fa-download': 'M12 3v12 m-5-5 5 5 5-5 M4 16v5h16v-5',
}
</script>

<template>
  <section id="course" class="mb-16 scroll-mt-16 sm:scroll-mt-18">
    <div class="text-center mb-10">
      <span class="inline-block px-3 py-1 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 text-sm mb-4">
        {{ getContent(locale).badge }}
      </span>
      <h3 class="text-3xl font-bold">{{ getContent(locale).title }}</h3>
    </div>

    <div class="grid md:grid-cols-3 gap-6">
      <div v-for="step in getContent(locale).steps" :key="step.title" 
           class="bg-white dark:bg-slate-800 rounded-2xl p-6 text-center hover:shadow-xl transition-all">
        <div class="tutorial-step-icon w-14 h-14 mx-auto mb-4 rounded-full flex items-center justify-center">
          <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
            <path :d="iconPaths[step.icon]" />
          </svg>
        </div>
        <h4 class="font-semibold mb-2">{{ step.title }}</h4>
        <p class="text-sm text-gray-500 dark:text-gray-400 md:min-h-[3.75rem]">{{ step.body }}</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.tutorial-step-icon {
  color: #fff;
  background-color: #4f46e5;
  background-image: linear-gradient(135deg, #6366f1, #a855f7);
}

@media (forced-colors: active) {
  .tutorial-step-icon {
    color: CanvasText;
    background: Canvas;
    border: 1px solid CanvasText;
  }
}
</style>
