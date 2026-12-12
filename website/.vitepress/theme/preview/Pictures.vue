<script setup lang="ts">
import { computed, ref } from 'vue'
import Icon from './Icon.vue'
import type { Photo } from './samples'

const props = defineProps<{ photos: Photo[], pdf: boolean, inline?: string }>()
const dialog = ref<HTMLDialogElement>()
const index = ref(0)
const current = computed(() => props.photos[index.value])
function show(i: number) {
  index.value = i
  dialog.value?.showModal()
}
function step(delta: number) {
  index.value = (index.value + delta + props.photos.length) % props.photos.length
}

const isTall = (photo: Photo) => photo.height > 2 * photo.width

// 同组有长图时全部通栏，避免图片中的文字被缩小。
const rows = computed(() => {
  if (props.photos.some(isTall)) return props.photos.map(photo => [photo])
  const groups: Photo[][] = []
  let i = 0
  if (props.photos.length % 2) groups.push([props.photos[i++]])
  for (; i < props.photos.length; i += 2) groups.push(props.photos.slice(i, i + 2))
  return groups
})
</script>

<template>
  <figure v-if="pdf" class="print-photos">
    <figcaption v-if="inline">{{ inline }} 的配图</figcaption>
    <div v-for="(row, n) in rows" :key="n">
      <img v-for="image in row" :key="image.src" v-bind="image" :style="{ flexGrow: row.length === 1 ? 1 : image.width / image.height }">
    </div>
  </figure>
  <template v-else>
    <button v-if="inline" class="inline-photo" type="button" :aria-label="'查看' + inline + '的图片'" @click="show(0)">
      <Icon name="single" />查看图片
    </button>
    <div v-else class="post-pictures" :data-size="photos.length">
      <button v-for="(image, i) in photos" :key="image.src" type="button" :aria-label="'放大图片，' + image.alt" @click="show(i)">
        <img v-bind="image" :class="{ tall: isTall(image) }">
        <span v-if="isTall(image) && photos.length > 1" class="tall-tag">长图</span>
      </button>
    </div>
    <dialog ref="dialog" class="photo-viewer" aria-label="查看原图" @click.self="dialog?.close()"
      @keydown.left.prevent="step(-1)" @keydown.right.prevent="step(1)">
      <img v-bind="current">
      <button type="button" class="close" aria-label="关闭大图" autofocus @click="dialog?.close()"><Icon name="close" /></button>
      <template v-if="photos.length > 1">
        <button type="button" class="prev" aria-label="上一张" @click="step(-1)"><Icon name="prev" /></button>
        <button type="button" class="next" aria-label="下一张" @click="step(1)"><Icon name="next" /></button>
        <span aria-live="polite">{{ index + 1 }} / {{ photos.length }}</span>
      </template>
    </dialog>
  </template>
</template>

<style scoped>
.post-pictures { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; margin-top: 8px }
.post-pictures[data-size="1"] { display: block; max-width: 100% }
.post-pictures button { display: block; position: relative; width: 100%; overflow: hidden; border-radius: 8px; cursor: zoom-in; background: #eef1f2 }
.post-pictures img { display: block; width: 100%; height: auto; transition: filter .15s }
.post-pictures:not([data-size="1"]) img { aspect-ratio: 1; object-fit: cover }
.post-pictures img.tall { object-position: top }
.tall-tag { position: absolute; bottom: 5px; right: 5px; background: #111a; color: white; font: 12px/18px sans-serif; padding: 0 5px; border-radius: 4px }
.post-pictures img:hover { filter: brightness(.92) }
.inline-photo { display: inline-flex; align-items: center; gap: 3px; margin-left: 4px; color: #eb7340; vertical-align: top; font: inherit }
.inline-photo svg { width: 15px }
.inline-photo:hover { text-decoration: underline }
.print-photos { margin: 10px 0 0 }
.print-photos figcaption { margin-bottom: 4px; color: #68716f; font-size: 17px; line-height: 26px; break-after: avoid }
.print-photos div { display: flex; align-items: flex-start; gap: 8px; break-inside: avoid }
.print-photos div + div { margin-top: 8px }
.print-photos img { width: 0; min-width: 0; height: auto; border-radius: 4px }
.photo-viewer {
  position: fixed; inset: 0; margin: auto; border: 0; padding: 0; background: transparent; color: white;
  max-width: none; max-height: none; width: 100vw; height: 100dvh;
}
.photo-viewer[open] { display: grid; place-items: center }
.photo-viewer::backdrop { background: #0b1016eb }
.photo-viewer img { display: block; width: auto; height: auto; max-width: 96vw; max-height: 88dvh; object-fit: contain }
.photo-viewer button, .photo-viewer span {
  position: absolute; border-radius: 24px; background: #101317a8; color: #fff; padding: 12px;
  display: flex; align-items: center; justify-content: center;
}
.photo-viewer button:hover { background: #111 }
.photo-viewer button svg { width: 22px; height: 22px }
.close { right: 16px; top: 16px }
.prev { left: 16px }
.next { right: 16px }
.photo-viewer span { bottom: 12px; padding: 4px 14px; font-size: 14px }
@media (max-width: 650px) {
  .post-pictures { gap: 3px }
  .post-pictures button { border-radius: 5px }
  .prev, .next { bottom: 10px }
}
</style>
