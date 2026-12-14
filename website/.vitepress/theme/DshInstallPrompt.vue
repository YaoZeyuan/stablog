<script setup>
import { nextTick, ref } from 'vue'
import prompt from './dsh-install.txt?raw'

defineProps({ primary: Boolean, preview: Boolean })
const text = prompt.trim()
const result = ref('')
const field = ref()

async function copyPrompt() {
  try {
    await navigator.clipboard.writeText(text)
    result.value = 'copied'
  } catch {
    result.value = 'manual'
    await nextTick()
    field.value?.select()
  }
}
</script>

<template>
  <div class="dsh-install" :class="{ standalone: preview }">
    <button type="button" class="copy-prompt" :class="{ 'download-main': primary }" @click="copyPrompt">
      <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2">
        <rect x="8" y="8" width="13" height="13" rx="2" />
        <path d="M15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2" />
      </svg>
      复制 DSH 安装提示词
    </button>
    <div class="prompt-result" role="status">
      <template v-if="result === 'copied'">已复制。请在 DSH 中新建对话，粘贴并发送。</template>
      <template v-else-if="result === 'manual'">浏览器未允许复制。请手动复制下方提示词，在 DSH 中新建对话，粘贴并发送。</template>
    </div>
    <textarea v-if="result === 'manual'" ref="field" readonly rows="7" aria-label="DSH 安装提示词" :value="text" />
    <details v-else-if="preview">
      <summary>查看安装提示词</summary>
      <pre>{{ text }}</pre>
    </details>
  </div>
</template>

<style scoped>
.dsh-install:not(.standalone) { display: contents; }
.copy-prompt {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 44px;
  font-weight: 650;
  color: var(--forest);
}
.copy-prompt.download-main, .standalone .copy-prompt {
  border-radius: 5px;
  padding: 9px 15px;
  color: white;
  background: var(--forest);
}
.copy-prompt:hover { text-decoration: underline; text-underline-offset: 3px; }
.copy-prompt:focus-visible { outline: 3px solid var(--brick); outline-offset: 3px; }
.prompt-result:empty { position: absolute; }
.prompt-result, textarea { order: 1; flex: 1 0 100%; font-size: 14px; line-height: 1.65; }
.prompt-result:not(:empty) { margin-block: 6px; color: var(--forest); }
textarea, pre {
  display: block;
  width: 100%;
  min-width: 0;
  margin-bottom: 12px;
  padding: 12px;
  border: 1px solid var(--rule);
  border-radius: 5px;
  background: var(--vp-c-bg);
  font-size: 14px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
summary { margin: 10px 0; cursor: pointer; font-size: 14px; color: var(--forest); }
</style>
