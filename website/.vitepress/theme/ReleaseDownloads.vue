<script setup>
import { computed, onMounted, ref, useId } from 'vue'
import { useData, withBase } from 'vitepress'
import { detectPlatform, downloadOptions } from './downloads.mjs'
import DshInstallPrompt from './DshInstallPrompt.vue'

const { frontmatter } = useData()
const release = computed(() => frontmatter.value.release)
const target = ref('unknown')
const options = computed(() => downloadOptions(target.value, release.value?.downloads))
const promptFirst = computed(() => !options.value.primary.length && options.value.guide === 'dsh')
const pluginGuide = withBase('/guide/install.html')
const desktopGuide = withBase('/desktop.html#install')
const expanded = ref(false)
const toggle = ref()
const listId = useId()

onMounted(async () => {
  target.value = await detectPlatform(navigator)
})

function closeMore() {
  if (!expanded.value) return
  expanded.value = false
  toggle.value.focus()
}
</script>

<template>
  <div class="downloads" @keydown.esc="closeMore">
    <div class="download-actions">
      <template v-for="pkg in options.primary" :key="pkg.id">
        <a v-if="pkg.url" class="download-main" :href="pkg.url" :aria-label="'下载 ' + pkg.label + ' ' + pkg.format">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" />
          </svg>
          {{ options.primary.length > 1 ? pkg.chip : '下载 ' + pkg.label }}
        </a>
        <span v-else class="unavailable">{{ pkg.chip }} 暂缺</span>
      </template>
      <DshInstallPrompt v-if="promptFirst" primary />
      <a v-else-if="!options.primary.length" class="download-main" :href="desktopGuide">
        查看安装指引 <span aria-hidden="true">→</span>
      </a>
      <button ref="toggle" type="button" :aria-controls="listId" :aria-expanded="expanded" @click="expanded = !expanded">
        更多
        <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6">
          <path d="m3 6 5 5 5-5" />
        </svg>
      </button>
      <slot />
    </div>
    <div v-if="release?.desktopVersion" class="download-hint">桌面版 v{{ release.desktopVersion }} · DSH 插件 v{{ release.version }}</div>
    <div v-if="options.hint" class="download-hint">{{ options.hint }}</div>
    <div v-show="expanded" :id="listId" class="download-list">
      <div v-if="!promptFirst" class="download-row">
        <span>DSH 插件</span>
        <DshInstallPrompt />
      </div>
      <div v-for="pkg in options.more" :key="pkg.id" class="download-row">
        <span>{{ pkg.label }}</span>
        <a v-if="pkg.url" :href="pkg.url" :aria-label="'下载 ' + pkg.label + ' ' + pkg.format">下载 {{ pkg.format }} ↓</a>
        <span v-else class="unavailable">暂未提供</span>
      </div>
      <div class="download-row">
        <a :href="desktopGuide">桌面版安装步骤</a>
        <a :href="pluginGuide">DSH 安装步骤</a>
      </div>
    </div>
    <details v-if="release" class="release-notes">
      <summary>v{{ release.version }} · {{ release.publishedAt }} <span>更新说明</span></summary>
      <ul>
        <li v-for="(change, index) in release.changes" :key="index">{{ change }}</li>
      </ul>
    </details>
  </div>
</template>

<style scoped>
.downloads {
  margin-block: 22px;
  font-size: 15px;
  line-height: 1.6;
  color: var(--ink);
}
.download-actions, .download-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.download-actions a.download-main, .download-actions button[aria-controls] {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 9px 15px;
  border: 1px solid var(--forest);
  border-radius: 5px;
  font-weight: 650;
  white-space: nowrap;
  text-decoration: none;
}
.download-actions a.download-main { background: var(--forest); color: white; }
.download-actions a.download-main:hover { background: #153c2a; border-color: #153c2a; }
.download-actions button[aria-controls] { color: var(--forest); border-color: #9cb3a5; }
.download-actions button[aria-controls]:is(:hover, [aria-expanded="true"]) { background: var(--vp-c-brand-soft); }
.download-actions button[aria-expanded="true"] svg { transform: rotate(180deg); }
.downloads :is(a, button, summary):focus-visible { outline: 3px solid var(--brick); outline-offset: 4px; }
.download-hint, .unavailable, .release-notes { color: var(--quiet); font-size: 14px; }
.download-hint, .release-notes { margin-top: 10px; }
.download-list { max-width: 32em; margin-top: 14px; border-top: 1px solid var(--rule); }
.download-row { justify-content: space-between; min-height: 44px; border-bottom: 1px solid var(--rule); }
.download-row a, .release-notes span { color: var(--forest); text-decoration: underline; text-underline-offset: 3px; }
.download-row a { padding-block: 10px; }
.release-notes summary { width: fit-content; cursor: pointer; }
.release-notes span { margin-left: 6px; }
.release-notes ul { list-style: disc; padding-left: 1.3em; margin-block: 10px; }
.release-notes li + li { margin-top: 6px; }
@media (max-width: 540px) {
  .download-actions { gap: 8px; }
  .download-actions a.download-main, .download-actions button { padding-inline: 10px; gap: 5px; }
}
</style>
