import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createRequire } from 'node:module'
import { weiboDay, weiboTime } from '../library/weibo-date.js'
import { renderMarkdownPost } from '../library/weibo-markdown-export.js'
import type { TypeMblog } from '../type/namespace/weibo.js'
import type { HtmlArtifact } from './html.js'

const { default: StringUtil } = createRequire(import.meta.url)('../library/util/string.js') as typeof import('../library/util/string.js')

type MarkdownOptions = {
  uid: string
  author: string
  posts: TypeMblog[]
  byYear: boolean
  directory: string
  staging: string
  signal?: AbortSignal
  progress: (processed: number) => void
  publish: (artifact: HtmlArtifact) => Promise<void>
}

export async function writeMarkdown({ uid, author, posts, byYear, directory, staging, signal, progress, publish }: MarkdownOptions) {
  if (!/^\d+$/.test(uid)) throw new Error('无效的微博账号')
  await mkdir(staging, { recursive: true })
  // 只保存分卷边界，沿用同一份有序记录，不受 HTML 每卷条数或 PDF 体积限制。
  const starts = [0]
  if (byYear) {
    let year = weiboDay(posts[0].created_timestamp_at).slice(0, 4)
    for (let i = 1; i < posts.length; i++) {
      const next = weiboDay(posts[i].created_timestamp_at).slice(0, 4)
      if (next !== year) starts.push(i)
      year = next
    }
  }
  for (const [index, start] of starts.entries()) {
    signal?.throwIfAborted()
    const end = starts[index + 1] ?? posts.length
    const [first, last] = [weiboDay(posts[start].created_timestamp_at), weiboDay(posts[end - 1].created_timestamp_at)].sort()
    const id = `${uid}-${index + 1}-md`
    const filename = StringUtil.volumeTitle(author, uid, index + 1, starts.length, end - start, first, last, 'md') + '.md'
    const pending = join(staging, id + '.md')
    const hash = createHash('sha256')
    async function* content() {
      let chunk = `# ${author.replace(/[\r\n]+/g, ' ')}（${uid}）\n\n${first} 至 ${last} · 共 ${end - start} 条微博 · 北京时间\n`
      for (let i = start; i < end; i++) {
        signal?.throwIfAborted()
        const post = posts[i]
        const time = post.created_timestamp_at
        const body = renderMarkdownPost(post)
        chunk += `\n## ${weiboDay(time)} ${weiboTime(time)}\n\n${body || '（无文字内容）'}\n`
        if (chunk.length >= 64 * 1024 || i + 1 === end) {
          hash.update(chunk)
          yield chunk
          chunk = ''
          progress(i + 1)
        }
      }
    }
    await pipeline(content(), createWriteStream(pending, { flags: 'wx' }), { signal })
    signal?.throwIfAborted()
    const archivePath = join(directory, `${id}-${hash.digest('hex')}.md`)
    await rename(pending, archivePath)
    await publish({ accountUid: uid, id, filename, archivePath })
  }
}
