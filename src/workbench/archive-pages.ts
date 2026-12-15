import { randomUUID } from 'node:crypto'
import type { Knex } from 'knex'
import { visiblePostParts } from '../library/weibo-detail.js'
import { needsLongText } from '../library/weibo-long-text.js'
import type { TypeMblog } from '../type/namespace/weibo.js'
import type { createArchivePreview } from './archive-preview.js'
import type { createJobs } from './jobs.js'
import { reuseLongText } from './range-scan.js'

type Jobs = Awaited<ReturnType<typeof createJobs>>
type Watch = { uid: string; pending: Map<string, number>; progress: string }
type Page = { html: string; watch?: string }

function detailProgress(uid: string, jobs: Awaited<ReturnType<Jobs['list']>>) {
  const progress: string[] = []
  for (const job of jobs) {
    if (job.config.isSkipFetch) continue
    const target = job.targets.find(item => item.uid === uid)
    if (!target || !['details', 'complete'].includes(target.stage)) continue
    const stage = target.stage === 'details' ? job.status : 'complete'
    progress.push(`${job.id}:${stage}:${target.detailsCompleted}:${target.longText.completed}`)
  }
  return progress.join(',')
}

function pendingCount(post: TypeMblog) {
  return Number(needsLongText(post)) + Number(needsLongText(visiblePostParts(post).original))
}

export function createArchivePages(db: Knex, preview: ReturnType<typeof createArchivePreview>) {
  // 每页最多 100 个 ID，只记录仍有摘要的卡片，不在服务里保留正文和 HTML。
  const watches = new Map<string, Watch>()
  function track(uid: string, pending: Map<string, number>, progress: string) {
    if (!pending.size) return
    const token = randomUUID()
    watches.set(token, { uid, pending, progress })
    if (watches.size > 128) watches.delete(watches.keys().next().value)
    return token
  }

  async function render(uid: string, posts: TypeMblog[]): Promise<Page> {
    const cards: TypeMblog[] = []
    const pending = new Map<string, number>()
    for (let post of posts) {
      if (pendingCount(post)) {
        post = structuredClone(post)
        await reuseLongText(db, post)
        const count = pendingCount(post)
        if (count) pending.set(post.id, count)
      }
      cards.push(post)
    }
    return { html: preview.render(cards, { deferCards: true }), watch: track(uid, pending, '') }
  }

  async function refresh(token: string, jobs: Awaited<ReturnType<Jobs['list']>>): Promise<Page | undefined> {
    const page = watches.get(token)
    if (!page) return { html: '' }
    const progress = detailProgress(page.uid, jobs)
    if (page.progress === progress) return
    const records = await db('total_mblog').where('account_uid', page.uid)
      .whereIn('id', [...page.pending.keys()]).pluck('raw_json')
    const changed: TypeMblog[] = []
    const pending = new Map<string, number>()
    for (const json of records) {
      const post: TypeMblog = JSON.parse(json)
      const before = page.pending.get(post.id)
      if (!before) continue
      await reuseLongText(db, post)
      const count = pendingCount(post)
      if (count < before) changed.push(post)
      if (count) pending.set(post.id, Math.min(before, count))
    }
    if (!changed.length && page.pending.size === pending.size) {
      page.progress = progress
      return
    }
    // 直到前端收到新令牌，旧令牌仍可重试同一批变更。
    return { html: preview.render(changed), watch: track(page.uid, pending, progress) }
  }

  return { render, refresh }
}
