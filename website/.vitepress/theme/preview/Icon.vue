<script setup lang="ts">
const paths = {
  repost: 'M3 10V6h13m-3-3 3 3-3 3M21 14v4H8m3-3-3 3 3 3M3 13v5h2m16-7V6h-2',
  single: 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2Zm-2 14 5-5 4 4 4-5 5 6M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
  thread: 'M10 13a5 5 0 0 0 7.3.4l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7.3-.4l-3 3a5 5 0 0 0 7 7l2-2',
  grid: 'M3 3h18v18H3zM9 3v18M15 3v18M3 9h18M3 15h18',
  tall: 'M7 2h10q1 0 1 1v18q0 1-1 1H7q-1 0-1-1V3q0-1 1-1ZM9 6h6M9 10h4M6 18l4-4 3 3 2-2 3 3',
  text: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 14q4 6 8 0M9 9v1M15 9v1',
  long: 'M4 5h16M4 10h16M4 15h16M4 20h10',
  video: 'M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM10 9v6l5-3Z',
  article: 'M3 4h14v14a2 2 0 0 0 4 0V8h-4M3 4v14a2 2 0 0 0 2 2h14M7 8h6M7 12h6M7 16h3',
  markdown: 'M2 5h20v14H2zM5 15V9l3 4 3-4v6M17 9v6m-2-2 2 2 2-2',
  missing: 'M3 3l18 18M9 5q8-2 13 7l-2 3M6 6q-3 2-4 6 6 10 16 6M9 9a4 4 0 0 0 6 6',
  screen: 'M4 3h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM8 21h8m-4-4v4',
  pdf: 'M6 2h8l5 5v15H5V2zM13 2v6h6M9 12h6M9 16h4',
  download: 'M12 2v13m-5-5 5 5 5-5M3 15v4q0 2 2 2h14q2 0 2-2v-4',
  share: 'M12 4H5q-2 0-2 2v13q0 2 2 2h13q2 0 2-2v-7M9 15 21 3m-6 0h6v6',
  comment: 'M5 3h14q2 0 2 2v10q0 2-2 2h-4l-3 4-3-4H5q-2 0-2-2V5q0-2 2-2ZM7 10h.5m4 0h.5m4 0h.5',
  like: 'M7 21H3V10h4m0 11V10l4-4 1-4c3 0 4 2 3 5l-.5 2H19q3 0 2 4l-1.5 6q-.5 2-3 2H7Z',
  close: 'M5 5l14 14M19 5 5 19', prev: 'M15 5l-7 7 7 7', next: 'M9 5l7 7-7 7',
}
defineProps<{ name: keyof typeof paths }>()
</script>

<template>
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path :d="paths[name]" />
  </svg>
</template>
