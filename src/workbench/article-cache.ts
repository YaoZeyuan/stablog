import type { Knex } from 'knex'
import type { FetchOptions } from '../command/fetch/customer.js'
import { pendingArticleId, savedArticleId } from '../library/weibo-detail.js'
import type { TypeMblog } from '../type/namespace/weibo.js'

function* savedArticles(post: TypeMblog) {
  for (let part = post; part; part = part.retweeted_status) {
    const article = part.article
    if (part.articleDeleted || part.articleUnavailable || typeof article?.title !== 'string' ||
        typeof article.content !== 'string' || !article.content.trim()) continue
    const id = savedArticleId(part, post)
    if (id) yield { id, article }
  }
}

// 每个博主首次需要补文章时才查档案。只记文章 ID 对应的微博 ID，避免把所有正文留在内存里。
export class ArticleCache {
  private sources?: Map<string, string>

  constructor(private db: Knex, private uid: string) {}

  remember(post: TypeMblog) {
    if (!this.sources) return
    for (const { id } of savedArticles(post)) this.sources.set(id, post.id)
  }

  private async loadSources(options: FetchOptions) {
    this.sources = new Map()
    let cursor = ''
    while (true) {
      options.assertAccount()
      // archived_article_posts 只筛候选，编号仍按微博卡片和正文解析，兼容旧版文章和转发。
      const rows = await this.db('total_mblog').where('account_uid', this.uid).where('id', '>', cursor)
        .whereRaw(`instr(raw_json, '"article"') > 0 AND json_valid(raw_json)`)
        .orderBy('id').limit(50).select('id', 'raw_json')
      if (!rows.length) return
      for (const row of rows) this.remember(JSON.parse(row.raw_json))
      cursor = rows.at(-1).id
    }
  }

  async reuse(post: TypeMblog, options: FetchOptions) {
    for (let part = post; part?.user; part = part.retweeted_status) {
      const id = pendingArticleId(part, post)
      if (!id) continue
      if (!this.sources) await this.loadSources(options)
      const sourceId = this.sources.get(id)
      if (!sourceId) continue
      const row = await this.db('total_mblog').where({ account_uid: this.uid, id: sourceId }).first('raw_json')
      if (!row) continue
      const match = Array.from(savedArticles(JSON.parse(row.raw_json))).find(source => source.id === id)
      if (!match) continue
      part.article = match.article
      options.onEvent?.({
        event: 'article_reused', uid: this.uid, postId: post.id, detailPostId: part.id, resourceId: id, sourcePostId: sourceId,
      })
    }
  }
}
