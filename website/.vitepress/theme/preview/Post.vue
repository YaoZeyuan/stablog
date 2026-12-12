<script setup lang="ts">
import { computed, ref } from 'vue'
import { authors, asset, itinerary, markdown, photos, type Scene } from './samples'
import Icon from './Icon.vue'
import Pictures from './Pictures.vue'

const props = defineProps<{ scene: Scene; pdf: boolean }>()
const author = computed(() => authors[props.scene.author])
const stats = ['转发', '评论', '点赞']
const statIcons = ['share', 'comment', 'like'] as const
const source = ref(false)
const gallery = [photos[1], photos[3], photos[5], photos[2], photos[4], photos[8], photos[6], photos[7], photos[9]]
</script>

<template>
  <article class="wb-post" :aria-label="scene.title + '示例，' + author.name">
    <header>
      <div class="portrait">
        <img :src="asset('avatar-' + scene.author + '.svg')" alt="" width="52" height="52">
        <span v-if="scene.author !== 3" aria-label="微博认证">V</span>
      </div>
      <div class="byline">
        <strong>{{ author.name }}
          <svg v-if="scene.author === 1 && !pdf" width="17" height="16" viewBox="0 0 18 16" fill="#ff9300" aria-label="微博会员">
            <path d="M1 4l4.5 2.5L9 1l3.5 5.5L17 4l-2 8H3zm2.3 9h11.4v1.6H3.3z" />
            <path d="M7 7.5 9 10l2-2.5" fill="none" stroke="white" stroke-width="1.5" />
          </svg>
        </strong>
        <div class="metadata"><time>2026-{{ scene.time }}</time><span>来自 {{ scene.id === 'video' ? '微博视频号' : author.source }}</span></div>
      </div>
    </header>
    <div class="post-body">
      <template v-if="scene.id === 'repost'">
        <p>好想把这片湖装进口袋。<img class="face" :src="asset('heart.png')" alt="[心]"> <span class="highlight">#在路上看世界#</span></p>
        <div class="quote">
          <strong>@山间来信</strong>
          <p>清晨六点的湖边。第一束光翻过山脊，整片湖水都亮了起来。<img class="face" :src="asset('sun.png')" alt="[太阳]"></p>
          <Pictures :photos="[photos[1], photos[3], photos[5]]" :pdf="pdf" />
        </div>
      </template>
      <template v-else-if="scene.id === 'single'">
        <p><span class="highlight">#山野日记#</span> 风停下来的那几分钟，山在水里又长了一遍。</p>
        <Pictures :photos="[photos[7]]" :pdf="pdf" />
      </template>
      <template v-else-if="scene.id === 'thread'">
        <p>沿着这条路一直往里走，可以听见水声。</p>
        <div class="reply-line">//<span class="highlight">@阿梨在路上</span>：走到这座桥就快到了。<Pictures inline="@阿梨在路上" :photos="[photos[4]]" :pdf="pdf" /></div>
        <div class="reply-line">//<span class="highlight">@山间来信</span>：早晨的入口好像一扇会发光的门。<Pictures inline="@山间来信" :photos="[photos[2]]" :pdf="pdf" /></div>
        <div class="quote">
          <strong>@小林的取景框</strong>
          <p>有人记得去瀑布的路怎么走吗？翻遍相册，只有终点的照片。<img class="face" :src="asset('cry.png')" alt="[允悲]"></p>
        </div>
      </template>
      <template v-else-if="scene.id === 'grid'">
        <p>把旅途中的九个瞬间拼在一起，从日出到日落。<span class="highlight">#旅行相册#</span></p>
        <Pictures :photos="gallery" :pdf="pdf" />
      </template>
      <template v-else-if="scene.id === 'tall'">
        <p>把沿湖走过的四站画在一张长图里。第二张是木桥，最后一张是等了半小时的晚霞。<span class="highlight">#山野日记#</span></p>
        <Pictures :photos="[itinerary, photos[4], photos[9]]" :pdf="pdf" />
      </template>
      <template v-else-if="scene.id === 'text'">
        <p>背了一路的三脚架，到了山顶才发现快装板落在家里了。<img v-for="n in 2" :key="n" class="face" :src="asset('cry.png')" alt="[允悲]"></p>
        <p>还好 <span class="highlight">@阿梨在路上</span> 的背包够稳。给今天的最佳摄影助理献花！<img class="face" :src="asset('flowers.png')" alt="[鲜花]"><img class="face" :src="asset('heart.png')" alt="[心]"></p>
      </template>
      <div v-else-if="scene.id === 'long'" class="prose">
        <p><span class="highlight">#山野日记#</span> 有一张照片，回来以后才知道自己没拍到。</p>
        <p>最后一班车还有四十分钟。我们坐在湖边的长椅上，把保温杯里剩下的半杯咖啡分了。旁边一位老人摊开报纸，先垫在椅子上，再郑重其事地把一条湿漉漉的小狗抱了上去。</p>
        <p>狗看湖，他看狗。我们三个坐在一排，谁都没有说话。过了好一会儿，他从口袋里摸出两块饼干，分给我们一人一块。他说，小狗每天都要来这里等船。</p>
        <p>回家整理相册，翻到最后是两只空杯子。那一刻太安静了，我连相机都忘了拿起来。</p>
      </div>
      <template v-else-if="scene.id === 'video'">
        <p>把今天最后一点天光留了下来。<span class="highlight">#日落时分#</span></p>
        <figure class="movie">
          <img v-bind="photos[9]">
          <figcaption><Icon name="video" />视频封面 <time>01:31</time></figcaption>
        </figure>
      </template>
      <template v-else-if="scene.id === 'article'">
        <p>发了一篇头条文章，记下这趟走得最慢的旅程。<img class="face" :src="asset('wow.png')" alt="[憧憬]"></p>
        <section class="essay prose">
          <h2>沿着芦苇荡，走到山脚下</h2>
          <Pictures :photos="[photos[6]]" :pdf="pdf" />
          <p>地图上只有一条细线，走到跟前才知道，路比两个人并肩还窄。两边的芦苇已经黄了，风吹过来，一大片细碎的沙沙声从脚边传到很远。</p>
          <p>拐过最后一道弯，远处的山突然就近了。我们把背包放在石头上，坐下来等天黑。</p>
        </section>
      </template>
      <section v-else-if="scene.id === 'markdown'" class="md-note">
        <div class="md-heading"><b>M</b>Markdown 博文
          <button v-if="!pdf" type="button" @click="source = !source">{{ source ? '查看排版' : '查看原文' }}</button>
        </div>
        <pre v-if="!pdf && source">{{ markdown }}</pre>
        <div v-else>
          <h2>这次拍湖景，用到了什么？</h2>
          <p>背包里只有 <strong>一机一镜</strong>，还有一块擦镜布。</p>
          <blockquote>先看水面，再决定把相机放在哪里。</blockquote>
          <ol>
            <li>蹲下来，用岸边的石头挡住杂乱的前景。</li>
            <li>关闭自动白平衡，固定在 <code>5200 K</code>，保留晨昏的色差。</li>
            <li>风刚停时连拍几张，再放大看看倒影。</li>
          </ol>
        </div>
      </section>
      <template v-else>
        <p>记下这份路线，下次想从北边的入口再走一遍。</p>
        <div class="quote unavailable"><Icon name="missing" />原微博已删除或不可见</div>
      </template>
    </div>
    <footer>
      <span v-for="(icon,i) in statIcons" :key="icon" :aria-label="stats[i] + ' ' + scene.counts[i]">
        <Icon v-if="!pdf" :name="icon" /><template v-else>{{ stats[i] + ' ' }}</template>{{ scene.counts[i] }}
      </span>
    </footer>
  </article>
</template>

<style scoped>
.wb-post {
  background: white; border-radius: 12px; padding: 16px 18px 0;
  color: #333; font: 15px/24px Arial, "PingFang SC", "Microsoft YaHei", sans-serif;
  overflow-wrap: anywhere; letter-spacing: normal;
}
.wb-post header { display: flex; gap: 10px; align-items: center }
.portrait { width: 52px; height: 52px; flex: none; position: relative }
.portrait img { width: 100%; height: 100%; border-radius: 50% }
.portrait span {
  position: absolute; bottom: -1px; right: -1px; width: 19px; height: 19px; font: italic 900 13px/15px Arial;
  text-align: center; color: white; border-radius: 50%; border: 2px solid white; background: #ff8200;
}
.byline strong { display: flex; align-items: center; gap: 5px; font-weight: 700; line-height: 21px }
.metadata { color: #939393; font-size: 13px; line-height: 16px; margin-top: 5px; display: flex; gap: 0 7px; flex-wrap: wrap }
.post-body { margin: 3px 0 0 62px }
.wb-post p { margin: 0 }
.highlight { color: #eb7340; white-space: nowrap }
.face { display: inline-block; width: 18px; height: 18px; vertical-align: -4px; margin: 0 1px }
.quote, .md-note { background: #f8f8f8; border-radius: 8px; padding: 10px 12px 12px; margin-top: 8px }
.quote strong { font-weight: 700; color: #333 }
.quote p { margin-top: 3px }
.unavailable { color: #777; display: flex; gap: 8px; align-items: center; padding: 18px }
.wb-post footer { display: grid; grid-template-columns: repeat(3, 1fr); margin: 2px -18px 0; color: #808080; font-size: 14px; min-height: 40px }
.wb-post footer span { display: flex; gap: 7px; align-items: center; justify-content: center }
.movie { margin: 8px 0 0; position: relative; border-radius: 8px; overflow: hidden; color: white }
.movie img { width: 100%; aspect-ratio: 16/9; object-fit: cover }
.movie figcaption {
  display: flex; align-items: center; gap: 6px; position: absolute; inset: auto 0 0; padding: 26px 15px 10px;
  font-size: 13px; background: linear-gradient(transparent, #0009);
}
.movie time { margin-left: auto }
.prose p + p, .essay p { margin-top: 14px }
.essay { padding-top: 14px; margin-top: 12px; border-top: 1px solid #eee }
.essay h2 { font-size: 21px; font-weight: 700; line-height: 1.5; margin: 0 0 12px }
.md-note { padding: 0 20px 16px; margin: 0 }
.md-heading { display: flex; align-items: center; gap: 5px; padding: 8px 0; color: #636363; font-size: 12px; line-height: 19px }
.md-heading b { font: 900 11px/13px Arial; color: white; background: #5986d8; width: 13px; text-align: center; border-radius: 3px }
.md-heading button { margin-left: auto; color: #546992 }
.md-note h2 { font-size: 17px; font-weight: 700; margin: 8px 0 }
.md-note blockquote { margin: 8px 0; border-left: 3px solid #ddd; padding-left: 14px; color: #666 }
.md-note ol { list-style: decimal; padding-left: 24px }
.md-note code { font-size: .9em; background: #eee; padding: 2px 4px; border-radius: 3px }
.md-note pre { white-space: pre-wrap; font-size: 14px; margin: 0 }
.paper .wb-post { padding: 0; font-size: 26px; line-height: 40px }
.paper .wb-post header { align-items: flex-start; padding-top: 5px; gap: 14px }
.paper .post-body { margin: 26px 0 0 }
.paper .portrait { width: 54px; height: 54px }
.paper .byline { min-width: 0; padding-top: 4px }
.paper .byline strong { font-size: 23px; line-height: 32px; font-weight: 400; gap: 12px }
.paper .byline strong::after {
  content: ""; flex: none; font-size: 24px; width: 1em; height: 1em; margin-inline: 3px; transform: scaleX(1.25);
  background: url("../../../../src/public/image/sprite.svg") no-repeat -1em -55em / 3em 57em;
}
.paper .metadata { color: #939393; font-size: 18px; line-height: 26px; margin-top: 2px; column-gap: 6px }
.paper .face { width: 1.2em; height: 1.2em; vertical-align: -.2em }
.paper .quote {
  margin: 13px calc(-1 * var(--paper-gutter)) 0; padding: 20px var(--paper-gutter);
  border-radius: 0; background: #f8f8f8; color: #666; line-height: 43px;
}
.paper .quote strong { font-weight: 400; color: #436d92 }
.paper .quote strong::after { content: ": "; color: #666 }
.paper .quote p { display: inline; margin: 0 }
.paper .reply-line { border-top: 1px solid #e0e5e2; padding: 12px 0; margin-top: 12px }
.paper .highlight { color: #436d92; white-space: normal }
.paper .essay h2, .paper .md-note h1 { font-size: 30px; line-height: 44px; break-after: avoid }
.paper .md-note h2, .paper .md-note code { font-size: inherit; line-height: inherit }
.paper .md-note ol { padding-left: 1.6em }
.paper .md-heading, .paper .movie figcaption { font-size: 17px; line-height: 26px }
.paper .md-heading b { font-size: 14px; width: 18px; line-height: 18px }
.paper .movie img { aspect-ratio: auto; height: auto }
.paper .movie figcaption { position: static; color: #606b65; background: transparent; padding: 4px 0 }
.paper .wb-post footer {
  display: flex; flex-wrap: wrap; gap: 4px 24px; min-height: auto; margin: 18px 0 0;
  color: #686f6c; font-size: 17px; line-height: 26px;
}
@media (max-width: 540px) {
  .wb-post { padding: 14px 13px 0 }
  .portrait { width: 42px; height: 42px }
  .post-body { margin: 10px 0 0 }
  .wb-post footer { margin-inline: -13px }
  .quote { padding: 9px }
  .metadata { font-size: 12px }
}
@media screen and (max-width: 540px) {
  .paper .wb-post footer { column-gap: 12px }
  .paper .md-note { padding-inline: 12px }
}
</style>
