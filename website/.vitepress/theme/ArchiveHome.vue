<script setup lang="ts">
import { ref } from 'vue'
import { withBase } from 'vitepress'

const previews = [
  {
    id: 'backup',
    title: '备份配置',
    description: '粘贴主页链接或 UID，按日期备份微博。到任务中心查看进度、保存电子书。',
    alt: '稳部落的备份配置页显示示例账号和抓取日期范围',
  },
  {
    id: 'archive',
    title: '本地档案',
    description: '选一个账号，像刷时间线一样翻看本地的正文、转发和图片。',
    alt: '本地档案按账号展示图文微博卡片',
  },
  {
    id: 'book',
    title: '离线电子书',
    description: '默认导出可搜索正文的 PDF。勾选 HTML，还能离线翻阅日历、放大配图。',
    alt: '浏览器中的离线 HTML 电子书，展示实际导出页面',
  },
] as const

const guides = [
  { title: '安装与登录', detail: '在 DSH 里打开稳部落', slug: 'install' },
  { title: '备份微博', detail: '从一条主页链接开始', slug: 'backup' },
  { title: '浏览与导出', detail: '翻阅本地档案，带走电子书', slug: 'archive' },
  { title: '异常速查', detail: '对照日志，判断是否需要重试', slug: 'exceptions' },
  { title: '备份与导出规则', detail: '核对条数、缓存与收录范围', slug: 'rules' },
  { title: '常见问题', detail: '找回进度、数据与图片', slug: 'faq' },
]

const selected = ref(0)
const tabs = ref<HTMLButtonElement[]>([])
const guideUrl = (slug: string) => withBase(`/guide/${slug}.html`)
const imageUrl = (id: string) => withBase(`/showcase/${id}.webp`)

function navigateTabs(event: KeyboardEvent, current: number) {
  let next = current
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowDown':
      next = (current + 1) % previews.length
      break
    case 'ArrowLeft':
    case 'ArrowUp':
      next = (current + previews.length - 1) % previews.length
      break
    case 'Home':
      next = 0
      break
    case 'End':
      next = previews.length - 1
      break
    default:
      return
  }
  event.preventDefault()
  selected.value = next
  tabs.value[next]?.focus()
}
</script>

<template>
  <div class="catalog">
    <section class="cover spread" aria-labelledby="cover-title">
      <div class="cover-copy">
        <p class="plugin-label"><span aria-hidden="true"></span>DeepSeek Harness 插件</p>
        <h1 id="cover-title">把微博，<br /><em>收进自己的书架。</em></h1>
        <p class="intro">
          用稳部落把微博文字、转发和图片保存在本地。随时翻阅自己的时间线，也可以导出 PDF 或离线 HTML 电子书。
        </p>
        <div class="cover-actions">
          <a class="preview-link" href="#workbench">看看工作台 </a>
          <a class="install-link" :href="guideUrl('install')">安装稳部落 <span aria-hidden="true">→</span></a>
        </div>
        <p class="platforms">
          <svg
            aria-hidden="true"
            viewBox="0 0 22 18"
            fill="none"
            stroke="currentColor"
            stroke-width="1.35"
            stroke-linejoin="round"
          >
            <rect x="3.2" y="2" width="15.6" height="10.5" rx="1.4" />
            <path d="m3.2 12.6-2 2.8h19.6l-2-2.8" />
          </svg>
          Windows <i>·</i> macOS <i>·</i> Linux
          <a :href="guideUrl('install') + '#update'">更新插件</a>
        </p>
      </div>
      <div class="cover-art">
        <img
          :src="withBase('/archive-cover.webp')"
          width="1536"
          height="1024"
          alt="绿色布面档案本上夹着一张海岸照片"
          fetchpriority="high"
        />
      </div>
    </section>

    <section id="workbench" class="workbench-section" aria-labelledby="workbench-title">
      <div class="spread">
        <h2 id="workbench-title" class="section-title">工作台预览</h2>
        <div class="showcase">
          <div class="preview-tabs" role="tablist" aria-label="选择工作台功能">
            <button
              v-for="(preview, i) in previews"
              :id="`tab-${preview.id}`"
              :key="preview.id"
              ref="tabs"
              role="tab"
              type="button"
              :aria-selected="selected === i"
              :tabindex="selected === i ? 0 : -1"
              :aria-controls="`panel-${preview.id}`"
              @click="selected = i"
              @keydown="navigateTabs($event, i)"
            >
              <span class="tab-title"
                ><span>{{ preview.title }}</span
                ><span class="tab-arrow" aria-hidden="true">↗</span></span
              >
              <span class="tab-description">{{ preview.description }}</span>
            </button>
          </div>
          <div class="viewer">
            <section
              v-for="(preview, i) in previews"
              v-show="selected === i"
              :id="`panel-${preview.id}`"
              :key="preview.id"
              role="tabpanel"
              :aria-labelledby="`tab-${preview.id}`"
            >
              <div class="shot-bar">
                <span class="window-dots" aria-hidden="true"><i></i><i></i><i></i></span>
                <span>稳部落 <i>/</i> {{ preview.title }}</span>
                <a
                  :href="imageUrl(preview.id)"
                  target="_blank"
                  rel="noopener"
                  :aria-label="`查看${preview.title}大图（新窗口）`"
                  >查看大图 ↗</a
                >
              </div>
              <a
                :href="imageUrl(preview.id)"
                target="_blank"
                rel="noopener"
                class="shot"
                :aria-label="`打开${preview.title}示例截图`"
              >
                <img :src="imageUrl(preview.id)" :alt="preview.alt" loading="lazy" decoding="async" />
              </a>
              <div v-if="preview.id === 'book'" class="book-download">
                <a :href="withBase('/showcase/sample-book.zip')" download>下载这本示例电子书 ↓</a>
              </div>
            </section>
          </div>
        </div>
      </div>
    </section>

    <section class="guide-section spread" aria-labelledby="guide-title">
      <h2 id="guide-title" class="section-title">使用指南</h2>
      <div class="guide-grid">
        <a v-for="guide in guides" :key="guide.slug" :href="guideUrl(guide.slug)">
          <strong>{{ guide.title }} <span aria-hidden="true">→</span></strong>
          <span>{{ guide.detail }}</span>
        </a>
      </div>
    </section>
  </div>
</template>
