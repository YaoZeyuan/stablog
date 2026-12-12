<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { withBase } from 'vitepress'
import { scenes, asset } from './samples'
import Post from './Post.vue'
import Icon from './Icon.vue'

const pdf = ref(false)
const active = ref<string>(scenes[0].id)
const feed = ref<HTMLElement>()
const menu = ref<HTMLElement>()
const heading = ref<HTMLElement>()
const posts = computed(() => Array.from(feed.value?.querySelectorAll<HTMLElement>('[data-scene]') ?? []))
const pageLabel = (n: number) => String(n).padStart(2, '0')

function select(id: string) {
  active.value = id
  const nav = menu.value
  const button = nav?.querySelector<HTMLElement>('[data-target="' + id + '"]')
  if (!button || !nav) return
  if (nav.scrollWidth > nav.clientWidth) nav.scrollLeft = button.offsetLeft - (nav.clientWidth - button.offsetWidth) / 2
  else if (nav.scrollHeight > nav.clientHeight) nav.scrollTop = button.offsetTop - (nav.clientHeight - button.offsetHeight) / 2
}

function scrollToPost(id: string) {
  const post = posts.value.find(el => el.dataset.scene === id)
  if (!post) return
  select(id)
  post.scrollIntoView({ block: 'start' })
}

async function changeView(id: string, print: boolean) {
  const url = new URL(location.href)
  if (print) url.searchParams.set('format', 'pdf')
  else url.searchParams.delete('format')
  url.hash = id
  history.replaceState(history.state, '', url)
  pdf.value = print
  await nextTick()
  scrollToPost(id)
}

function trackScroll() {
  if (!heading.value || !menu.value) return
  const top = heading.value.getBoundingClientRect().bottom + (window.innerWidth <= 800 ? 54 : 0)
  const bottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2
  // 键盘聚焦吸顶控件或末尾空间不足时，保留仍在视口上半部的指定场景。
  const anchor = posts.value.find(el => el.id === active.value && location.hash === '#' + el.id)
  if (anchor) {
    const y = anchor.getBoundingClientRect().top
    if (y >= top - 3 && y <= (bottom ? window.innerHeight : (window.innerHeight + top) / 2)) return
  }
  const current = posts.value.filter(el => el.getBoundingClientRect().top <= top + 80 || bottom).at(-1)
  const id = current?.dataset.scene ?? scenes[0].id
  if (active.value !== id) select(id)
}

onMounted(async () => {
  pdf.value = new URLSearchParams(location.search).get('format') === 'pdf'
  await nextTick()
  if (location.hash) scrollToPost(location.hash.slice(1))
  trackScroll()
  window.addEventListener('scroll', trackScroll, { passive: true })
})
onUnmounted(() => window.removeEventListener('scroll', trackScroll))
</script>

<template>
  <main class="layout-preview" :class="{ paper: pdf }">
    <header ref="heading" class="toolbar">
      <h1>微博排版预览</h1>
      <div class="formats" role="group" aria-label="预览格式">
        <button :aria-pressed="!pdf" @click="changeView(active, false)"><Icon name="screen" />HTML</button>
        <button :aria-pressed="pdf" @click="changeView(active, true)"><Icon name="pdf" />PDF</button>
      </div>
      <a :href="withBase('/showcase/book/index.html')" class="download" target="_blank" rel="noopener" aria-label="试读电子书目录" title="试读电子书目录">
        <Icon name="grid" /><span>试读目录</span>
      </a>
      <a :href="asset('sample.pdf')" class="download" aria-label="下载 PDF 样张" title="下载 PDF 样张" download="稳部落-排版样张.pdf">
        <Icon name="download" /><span>下载 PDF 样张</span>
      </a>
    </header>
    <aside>
      <nav ref="menu" aria-label="微博场景">
        <h2>内容场景</h2>
        <button v-for="scene in scenes" :key="scene.id" :data-target="scene.id"
          :aria-current="active === scene.id ? 'location' : undefined" @click="changeView(scene.id, pdf)">
          <Icon :name="scene.id" />{{ scene.title }}
        </button>
      </nav>
      <p aria-live="polite">{{ pdf ? '每条微博独立成页。转发里的图片随原文展开，保留完整画面。' : '点击配图或「查看图片」可放大，切换到 PDF 可对照同一条微博。' }}</p>
    </aside>
    <div ref="feed" class="feed">
      <section v-for="(scene, i) in scenes" :key="scene.id" :id="scene.id" :data-scene="scene.id" :aria-label="scene.title">
        <Post :scene="scene" :pdf="pdf" />
        <div v-if="pdf" class="folio"><span>稳部落 · 微博档案</span><span>{{ pageLabel(i + 1) }} / {{ scenes.length }}</span></div>
      </section>
      <footer class="credits">
        预览使用虚构账号和示例文字。
        <a :href="withBase('/showcase/sample-book.zip')" download>下载 HTML 样书</a>
        <a :href="asset('photos/credits.txt')" target="_blank" rel="noopener">摄影作品来源</a>
      </footer>
    </div>
  </main>
</template>

<style>
.weibo-showcase { --preview-bg: #f2f4f5; background: var(--preview-bg); --vp-nav-bg-color: #fff }
html:has(.weibo-showcase dialog[open]) { overflow: hidden }
.weibo-showcase .VPContent { overflow: visible }
</style>

<style scoped>
.layout-preview {
  --toolbar: 92px; --top: calc(var(--vp-nav-height) + var(--toolbar));
  display: grid; grid-template-columns: 210px minmax(0, 642px); gap: 0 22px; align-items: start;
  max-width: 874px; margin: 0 auto; padding: 0 0 56px; letter-spacing: normal;
  font: 15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
}
.toolbar {
  grid-column: 1/-1; display: flex; align-items: center; gap: 20px; position: sticky;
  top: var(--vp-nav-height); height: var(--toolbar); background: var(--preview-bg); z-index: 3;
}
h1 { font: 700 30px/1.2 var(--vp-font-family-base); letter-spacing: .02em; margin-right: auto }
.formats { display: flex; background: #e4e8e9; border-radius: 10px; padding: 4px; gap: 2px }
.formats button, .download, nav button { display: flex; align-items: center; gap: 8px; color: #57635f }
.formats button { font-size: 14px; font-weight: 600; padding: 6px 15px; border-radius: 7px }
.formats button[aria-pressed="true"] { background: #fff; color: var(--forest); box-shadow: 0 1px 4px #192c2126 }
.download { color: var(--forest); font-size: 14px; font-weight: 600 }
.download:hover, .credits a:hover { text-decoration: underline; text-underline-offset: 3px }
aside { display: grid; gap: 16px; position: sticky; top: var(--top); z-index: 2 }
nav {
  padding: 10px; background: white; border-radius: 12px; position: relative;
  max-height: calc(100dvh - var(--top) - 22px); overflow: auto; scrollbar-width: thin;
}
nav h2 { padding: 6px 14px 10px; color: #767e7b; font-size: 13px; font-weight: 500 }
nav button {
  width: 100%; font-size: 15px; border-radius: 8px; gap: 12px;
  height: 42px; margin-bottom: 2px; padding: 0 14px; color: #404945; white-space: nowrap;
}
nav button svg { color: #737f7b }
nav button:hover { background: #f5f7f6 }
nav button[aria-current] { color: #235d46; font-weight: 600; background: #e8f2ed }
nav button[aria-current] svg { color: inherit; stroke-width: 2 }
aside p { color: #677371; font-size: 13px; line-height: 1.8; padding: 0 12px }
.feed { min-width: 0 }
.feed section { scroll-margin-top: var(--top) }
.feed section + section { margin-top: 12px }
.credits { color: #697572; font-size: 13px; padding: 22px 6px }
.credits a { color: var(--forest); white-space: nowrap }
.paper .feed section {
  --paper-gutter: 27px;
  padding: 20px var(--paper-gutter) 15px; background: #fff; border: 1px solid #e1e5e4;
  box-shadow: 0 2px 6px #17342c0a; print-color-adjust: exact;
}
.folio {
  display: flex; justify-content: space-between; margin-top: 14px; padding-top: 12px; border-top: 1px solid #dbe2df;
  color: #648075; font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums;
}
@media (max-height: 745px) {
  nav button { height: 36px }
  aside p { display: none }
}
@media (max-width: 920px) {
  .layout-preview { margin-inline: 18px; grid-template-columns: 186px minmax(0, 1fr); gap: 0 14px }
  nav button { padding-inline: 10px; gap: 9px }
}
@media screen and (max-width: 800px) {
  .layout-preview { display: block; max-width: 642px; margin: 0 auto; --toolbar: 68px }
  .toolbar { gap: 14px; padding: 0 12px }
  h1 { font-size: clamp(18px, 5.2vw, 25px) }
  .formats button { padding: 5px 10px; gap: 5px; font-size: 13px }
  aside { display: block; background: var(--preview-bg); padding-bottom: 10px }
  aside p, nav h2 { display: none }
  nav { display: flex; gap: 4px; overflow: auto; scrollbar-width: none; padding: 5px; border-radius: 9px }
  nav button { padding-inline: 11px; font-size: 14px; height: 34px; margin: 0; gap: 6px; width: auto }
  nav button svg { width: 16px }
  .feed section { scroll-margin-top: calc(var(--top) + 54px) }
  .paper .feed { container-type: inline-size }
  .paper .feed section { --paper-gutter: calc(100cqw * 27 / 642); padding-block: calc(100% * 20 / 642) 12px }
}
@media (max-width: 600px) {
  .layout-preview { padding-inline: 8px }
  .toolbar { gap: 10px; padding-inline: 3px }
  .download span { display: none }
  .download { padding: 7px 3px }
  .download svg { width: 20px; height: 20px }
}
@media (max-width: 370px) {
  .formats button svg { display: none }
}
@media print {
  .toolbar, aside, .credits { display: none }
  .layout-preview { display: block; margin: 0; padding: 0; max-width: none }
  .paper .feed section { border: 0; margin: 0; box-shadow: none; break-before: page }
  .paper .feed section:first-child { break-before: auto }
}
</style>
