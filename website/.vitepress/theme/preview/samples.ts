import { withBase } from 'vitepress'

export const scenes = [
  { id: 'repost', title: '转发配图', author: 1, time: '12-10 18:26', counts: [36, 58, 1246] },
  { id: 'single', title: '单图微博', author: 2, time: '12-10 17:42', counts: [82, 125, 2513] },
  { id: 'thread', title: '转发链图片', author: 3, time: '12-10 14:20', counts: [18, 42, 356] },
  { id: 'grid', title: '九宫格', author: 1, time: '12-09 20:06', counts: [176, 278, 3681] },
  { id: 'tall', title: '长图与照片', author: 1, time: '12-09 16:35', counts: [67, 39, 812] },
  { id: 'text', title: '文字与表情', author: 3, time: '12-09 12:18', counts: [2, 19, 108] },
  { id: 'long', title: '长微博', author: 2, time: '12-08 23:53', counts: [29, 61, 764] },
  { id: 'video', title: '视频封面', author: 3, time: '12-08 16:10', counts: [56, 35, 892] },
  { id: 'article', title: '头条文章', author: 2, time: '12-08 08:26', counts: [85, 67, 967] },
  { id: 'markdown', title: 'Markdown 博文', author: 3, time: '12-07 19:10', counts: [63, 42, 731] },
  { id: 'missing', title: '原文不可见', author: 1, time: '12-07 10:22', counts: [0, 3, 15] },
] as const

export type Scene = typeof scenes[number]
export const authors = {
  1: { name: '阿梨在路上', source: 'iPhone 客户端' },
  2: { name: '山间来信', source: '微博网页版' },
  3: { name: '小林的取景框', source: '微博网页版' },
}

export const asset = (file: string) => withBase('/preview/' + file)
function photo(id: number, alt: string, width: number, height: number) {
  return { src: asset('photos/' + id + '.jpg'), alt, width, height }
}
export const photos = {
  1: photo(1, '雪山和青绿色的湖水', 960, 640),
  2: photo(2, '穿过林间小路的阳光', 960, 836),
  3: photo(3, '从独木舟上远眺群山', 853, 1280),
  4: photo(4, '林间的瀑布和木桥', 960, 640),
  5: photo(5, '阳光下停靠在湖边的独木舟', 853, 1280),
  6: photo(6, '芦苇荡与远山', 960, 641),
  7: photo(7, '傍晚的群山和湖中倒影', 960, 641),
  8: photo(8, '松林和沿着岩壁落下的瀑布', 853, 1280),
  9: photo(9, '日落时分的山峰与湿地', 960, 641),
}
export type Photo = typeof photos[1]
export const itinerary: Photo = {
  src: asset('itinerary.svg'), width: 720, height: 1740,
  alt: '沿湖慢行路线，清晨从北岸码头出发，穿过松林木桥和芦苇浅滩，傍晚抵达日落湾',
}

export const markdown = `## 这次拍湖景，用到了什么？

背包里只有 **一机一镜**，还有一块擦镜布。

> 先看水面，再决定把相机放在哪里。

1. 蹲下来，用岸边的石头挡住杂乱的前景。
2. 关闭自动白平衡，固定在 \`5200 K\`，保留晨昏的色差。
3. 风刚停时连拍几张，再放大看看倒影。`
