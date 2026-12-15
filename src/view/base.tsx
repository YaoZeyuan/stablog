import React from 'react'
import ReactDomServer from 'react-dom/server'
import TypeWeibo from '../type/namespace/weibo'
import CommonUtil from '../library/util/common'
import { renderWeiboText, webLink } from '../library/archive-image-markup'
import { weiboDay, weiboTime } from '../library/weibo-date'
import { visiblePostParts } from '../library/weibo-detail'
import { needsLongText, summaryText } from '../library/weibo-long-text'
import { markdownPost } from '../library/weibo-markdown'
import { visibleText } from '../library/archive-search-text'
import renderCatalog from './catalog'
import _ from 'lodash'

function PostText({ post, className, sharedLinks }: {
  post: TypeWeibo.TypeMblog
  className?: string
  sharedLinks?: TypeWeibo.TypeMblog['url_struct']
}) {
  const pending = needsLongText(post)
  const useSummary = pending || post.longTextUnavailable
  const markdown = !useSummary && markdownPost(post)
  if (markdown) {
    // 同一条原文可出现在多条转发中。每张卡片独立切换，离线打开也无需执行脚本。
    const toggle = 'markdown-' + CommonUtil.getUuid()
    const body = renderWeiboText(markdown.html, false, post.url_struct, sharedLinks)
    return <div className={className}>
      <div className="weibo-markdown">
        {markdown.source && <input className="weibo-markdown-switch" type="checkbox" id={toggle} />}
        <div className="weibo-markdown-header">
          <span className="weibo-markdown-label">Markdown博文</span>
          {markdown.source && <div className="weibo-markdown-actions">
            <label htmlFor={toggle} className="weibo-markdown-toggle">
              <span className="show-source">查看原文</span><span className="show-rendered">查看排版</span>
            </label>
            <button className="weibo-markdown-copy" type="button" title="复制 Markdown 原文" aria-live="polite">复制</button>
          </div>}
        </div>
        <div className="markdown-body weibo-markdown-body" dangerouslySetInnerHTML={{ __html: body }} />
        {markdown.source && <pre className="weibo-markdown-source">{markdown.source}</pre>}
      </div>
    </div>
  }
  const text = useSummary ? summaryText(post.text) : post.text
  const plain = !useSummary && post.longTextLoaded && text === post.raw_text
  const markup = { __html: renderWeiboText(text, plain, post.url_struct, sharedLinks) }
  return <>
    {plain
      ? <div className={className}><span className="weibo-plain-text" dangerouslySetInnerHTML={markup} /></div>
      : <div className={className} dangerouslySetInnerHTML={markup} />}
    {pending && <span className="weibo-longtext-pending">全文待补全</span>}
  </>
}

type PageInfo = TypeWeibo.TypeMblog['page_info']

// 有 ID 时以 ID 为准。旧记录缺少 ID 才比较地址，忽略新浪图床同一文件不同的签名。
function sameImage(left?: string, right?: string) {
  if (!left || !right) return false
  if (left === right) return true
  const a = URL.parse(left, 'https://weibo.com')
  const b = URL.parse(right, 'https://weibo.com')
  return a && b && /(?:^|\.)sinaimg\.cn$/.test(a.hostname)
    && a.hostname === b.hostname && a.pathname === b.pathname
}

function sameVideo(left: PageInfo, right: PageInfo) {
  if (left?.type !== 'video' || right?.type !== 'video') return false
  if (left.object_id && right.object_id) return left.object_id === right.object_id
  if (left.page_url && right.page_url) return left.page_url === right.page_url
  return sameImage(left.page_pic?.url, right.page_pic?.url)
}

function PostMedia({ pictures, video }: { pictures?: TypeWeibo.TypeMblog['pics']; video?: PageInfo }) {
  if (!pictures?.length && video?.type !== 'video') return null
  const fid = video?.object_id
  const link = /^1034:\d+$/.test(fid ?? '') ? 'https://video.weibo.com/show?fid=' + fid : undefined
  const cover = <img src={video?.page_pic?.url || ''} className="video-img" alt={link ? '在微博打开视频' : '视频封面'} />
  return <>
    {!!pictures?.length && <div className="weibo-img-list-container">
      <div className="weibo-media-wraps weibo-media media-b">
        <ul className="m-auto-list" data-count={pictures.length}>
          {pictures.map(picture => <li key={picture.pid || picture.large.url} className="m-auto-box">
            <div className="m-img-box m-imghold-square">
              <img src={picture.large.url} alt="微博配图" />
            </div>
          </li>)}
        </ul>
      </div>
    </div>}
    {video?.type === 'video' && <div className="weibo-video-container">
      <div className="video-img-container">
        {link ? <a href={link} target="_blank" rel="noopener noreferrer">{cover}</a> : cover}
      </div>
      <div className="video-info-container">
        <div className="card-video_plusInfo">{video.play_count != null ? video.play_count + ' 次播放' : '视频封面'}</div>
        <div className="card-video_during">{CommonUtil.seconds2DuringStr(video.media_info?.duration)}</div>
      </div>
    </div>}
  </>
}

function PostArticle({ article }: { article?: TypeWeibo.TypeMblog['article'] }) {
  if (!article) return null
  const cover = article.cover_img?.image?.url
  return <section className="weibo-article-container">
    <div className="main_editor">
      <h2 className="title">{article.title}</h2>
      {cover && <div className="main_toppic"><img src={cover} alt="文章封面" /></div>}
      <div className="article-content" dangerouslySetInnerHTML={{ __html: renderWeiboText(article.content) }} />
    </div>
  </section>
}

function PostHeader({ post }: { post: TypeWeibo.TypeMblog }) {
  const { user, created_timestamp_at: time } = post
  const source = typeof post.source === 'string' ? visibleText(post.source) : ''
  return <header className="weibo-top m-avatar-box">
    <div className="m-img-box">
      <img src={user?.avatar_hd} data-avatar-large={user?.avatar_large}
        data-profile-image={user?.profile_image_url} data-archive-avatar="true" alt="" />
      {user?.verified === true && <i className="m-icon-goldv-static" title="微博认证">V</i>}
    </div>
    <div className="m-text-box">
      <h3>
        {user?.screen_name || user?.id || '微博用户'}
        {user?.mbrank > 0 && <i className="m-icon-vip" title="微博会员" />}
      </h3>
      <h4>
        <span className="time">{weiboDay(time)}</span>
        <span>{weiboTime(time)}</span>
        {source && <span>来自 {source}</span>}
      </h4>
    </div>
  </header>
}

function PostStats({ post }: { post: TypeWeibo.TypeMblog }) {
  return <footer className="m-ctrl-box">
    <div className="m-diy-btn" title="转发"><i className="m-font-forward" /><h4>{post.reposts_count ?? 0}</h4></div>
    <div className="m-diy-btn" title="评论"><i className="m-font-comment" /><h4>{post.comments_count ?? 0}</h4></div>
    <div className="m-diy-btn" title="点赞"><i className="m-icon-like" /><h4>{post.attitudes_count ?? 0}</h4></div>
  </footer>
}

class Base {
  static renderIndex = renderCatalog

  static generatePageElement(title: string, contentElementList: Array<React.ReactElement<any>>) {
    return (
      <html lang="zh-CN">
        <head>
          <meta charSet="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <meta httpEquiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; base-uri 'none'" />
          <title>{title}</title>
          <link rel="stylesheet" type="text/css" href="../css/normalize.css" />
          <link rel="stylesheet" type="text/css" href="../css/markdown.css" />
          <link rel="stylesheet" type="text/css" href="../css/customer.css" />
          <link rel="stylesheet" type="text/css" href="../css/archive-preview.css" />
        </head>
        <body id="archive-preview">
          <div className="container">{contentElementList}</div>
        </body>
      </html>
    )
  }

  /**
   * 生成单个微博的Element
   * @param mblog
   */
  static generateSingleWeiboElement(mblog: TypeWeibo.TypeMblog) {
    if (_.isEmpty(mblog)) {
      return <div key={CommonUtil.getUuid()} />
    }
    // 列表可能把原博的媒体再挂到转发上。只隐藏会在原博中实际展示的重复项。
    const quoted = mblog.retweeted_status
    const { original, article } = visiblePostParts(mblog)
    const pictures = mblog.pics?.filter(pic => !original?.pics?.some(other =>
      pic.pid && other.pid ? pic.pid === other.pid : sameImage(pic.large.url, other.large.url)))
    const sharedVideo = sameVideo(mblog.page_info, original?.page_info)
    // 原博的卡片有时缺少封面、时长或视频 ID，可用外层同一视频的信息补齐。
    const originalVideo = sharedVideo ? {
      ...mblog.page_info,
      ...original.page_info,
      object_id: original.page_info.object_id || mblog.page_info.object_id,
      page_pic: original.page_info.page_pic ?? mblog.page_info.page_pic,
      media_info: {
        ...original.page_info.media_info,
        duration: original.page_info.media_info?.duration ?? mblog.page_info.media_info?.duration,
      },
    } : original?.page_info
    return (
      <div key={mblog.id} className="mblog-container" data-post-id={mblog.id}>
        <div className="card">
          <div className="card-wrap">
            <div className="card-main">
              <PostHeader post={mblog} />
              <article className="weibo-main">
                <div className="weibo-og">
                  <PostText post={mblog} className="weibo-text" />
                </div>
                <PostMedia pictures={pictures} video={sharedVideo ? undefined : mblog.page_info} />
                <PostArticle article={article} />
                {original ? <div className="weibo-rp">
                  <div className="weibo-text">
                    <span className="quote-author">
                      <a href={webLink(original.user.profile_url)}>@{original.user.screen_name}</a>
                    </span>
                    <PostText post={original} sharedLinks={mblog.url_struct} />
                  </div>
                  <PostMedia pictures={original.pics} video={originalVideo} />
                  <PostArticle article={original.article} />
                </div> : !_.isEmpty(quoted) && <div className="weibo-rp">
                  <div className="weibo-text unavailable"
                    dangerouslySetInnerHTML={{ __html: renderWeiboText(quoted.text || '原微博已删除或不可见') }} />
                </div>}
              </article>
              <PostStats post={mblog} />
            </div>
          </div>
        </div>
      </div>
    )
  }

  static generateFooterGuideAction({ date, previous, next }: { date: string; previous?: string; next?: string }) {
    const icon = (path: string) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg>
    const back = icon('M20 12H4m7-7-7 7 7 7')
    const forward = icon('M4 12h16m-7-7 7 7-7 7')
    return <nav className="footer-container" aria-label="按日期阅读" key="footer-guide">
      {previous
        ? <a rel="prev" href={`./${previous}.html`}>上一页{back}<time dateTime={previous}>{previous}</time></a>
        : <span aria-disabled="true">上一页{back}<small>本卷首页</small></span>}
      <a className="back-to-calendar" href={`../index.html#day-${date}`}>
        返回目录{icon('M3 5h1m5 0h12M3 12h1m5 0h12M3 19h1m5 0h12')}<time dateTime={date}>{date}</time>
      </a>
      {next
        ? <a rel="next" href={`./${next}.html`}>下一页{forward}<time dateTime={next}>{next}</time></a>
        : <span aria-disabled="true">下一页{forward}<small>本卷末页</small></span>}
    </nav>
  }

  static renderToString(contentElement: React.ReactElement<any>) {
    return '<!doctype html>' + ReactDomServer.renderToString(contentElement)
  }
}
export default Base
