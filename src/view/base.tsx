import React from 'react'
import ReactDomServer from 'react-dom/server'
import TypeWeibo, { TypeWeiboListByDay } from '../type/namespace/weibo'
import CommonUtil from '../library/util/common'
import { renderWeiboText } from '../library/archive-image-markup'
import { weiboDay } from '../library/weibo-date'
import { needsLongText, summaryText } from '../library/weibo-long-text'
import { markdownPost } from '../library/weibo-markdown'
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
        <ul className="m-auto-list">
          {pictures.map(picture => <li key={picture.pid || picture.large.url} className="m-auto-box">
            <div className="m-img-box m-imghold-square">
              <img src={picture.large.url} />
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
        <div className="card-video_plusInfo"> {video.play_count} </div>
        <div className="card-video_during">{CommonUtil.seconds2DuringStr(video.media_info?.duration || 0)}</div>
      </div>
    </div>}
  </>
}

class Base {
  static renderIndex(bookname: string, recordList: Array<TypeWeiboListByDay>) {
    let indexList: Array<React.ReactElement<any>> = []
    for (let record of recordList) {
      let indexItem = (
        <li key={CommonUtil.getUuid()}>
          <a className="list-group-item" href={`./${record.title}.html`}>
            {record.title}
          </a>
        </li>
      )
      indexList.push(indexItem)
    }

    const indexTableElement = (
      <div key="index" className="panel panel-success center-block">
        <div className="panel-heading">{bookname}</div>
        <div className="list-group">
          <ol>{indexList}</ol>
        </div>
      </div>
    )

    const pageElement = this.generatePageElement(bookname, [indexTableElement])
    let content = this.renderToString(pageElement)
    return content
  }

  static generatePageElement(title: string, contentElementList: Array<React.ReactElement<any>>) {
    return (
      <html lang="zh-CN">
        <head>
          <meta charSet="utf-8" />
          <meta httpEquiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; base-uri 'none'" />
          <title>{title}</title>
          <link rel="stylesheet" type="text/css" href="../css/normalize.css" />
          <link rel="stylesheet" type="text/css" href="../css/markdown.css" />
          <link rel="stylesheet" type="text/css" href="../css/customer.css" />
          <link rel="stylesheet" type="text/css" href="../css/bootstrap.css" />
        </head>
        <body>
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
    const original = quoted && quoted.state !== 7 && quoted.state !== 8 && !_.isEmpty(quoted.user) ? quoted : undefined
    const pictures = mblog.pics?.filter(pic => !original?.pics?.some(other =>
      pic.pid && other.pid ? pic.pid === other.pid : sameImage(pic.large.url, other.large.url)))
    const sharedVideo = sameVideo(mblog.page_info, original?.page_info)
    // 原博的卡片有时缺少封面或视频 ID，可用外层同一视频的信息补齐。
    const originalVideo = sharedVideo ? {
      ...mblog.page_info,
      ...original.page_info,
      object_id: original.page_info.object_id || mblog.page_info.object_id,
      page_pic: original.page_info.page_pic ?? mblog.page_info.page_pic,
    } : original?.page_info
    // 微博常把原文的短链映射放在外层转发记录上。
    const sharedLinks = mblog.url_struct
    function generateMlogRecord(mblog: TypeWeibo.TypeMblog) {
      let mblogEle = null
      if (!mblog) {
        // blog记录不存在, 直接返回即可
        return mblogEle
      }
      if (!original) {
        // 微博不可见(已被删除/半年内可见/主动隐藏/etc)
        mblogEle = (
          <div className="weibo-rp">
            <div className="weibo-text">
              <span>
                <a>---</a>:
              </span>
              <span dangerouslySetInnerHTML={{ __html: renderWeiboText(mblog.text) }} />
            </div>
            <div>
              {/* 如果是图片的话, 需要展示九张图 */}
              <div className="weibo-media-wraps weibo-media media-b">
                <ul className="m-auto-list" />
              </div>
            </div>
          </div>
        )
        return mblogEle
      }
      let articleRecord = mblog.article
      let articleElement = null
      if (articleRecord) {
        // 渲染文章元素
        let isExistCoverImg = articleRecord?.cover_img?.image?.url
        let coverImgEle = isExistCoverImg ? (
          <div className="main_toppic">
            <div className="picbox">
              <img node-type="articleHeaderPic" src={articleRecord?.cover_img?.image?.url} />
            </div>
          </div>
        ) : null
        articleElement = (
          <div className="WB_artical">
            <div className="article-split-line"></div>
            {coverImgEle}
            <div className="main_editor " node-type="articleContent">
              <div className="title" node-type="articleTitle">
                {articleRecord.title}
              </div>
              <div className="art-line"></div>
              <div className="WB_editor_iframe_new" node-type="contentBody">
                {/* 正文 */}
                <div className="article-content" dangerouslySetInnerHTML={{ __html: renderWeiboText(articleRecord.content) }} />
                <div className="DCI_v2 clearfix" />
              </div>
            </div>
          </div>
        )
      }
      mblogEle = (
        <div className="weibo-rp">
          <div className="weibo-text">
            <span>
              <a href={mblog.user.profile_url}>@{mblog.user.screen_name}</a>:
            </span>
            <PostText post={mblog} sharedLinks={sharedLinks} />
          </div>
          <PostMedia pictures={mblog.pics} video={originalVideo} />
          <div className="weibo-article-container">
            {/* 文章内容 */}
            {articleElement}
          </div>
        </div>
      )
      return mblogEle
    }
    let retweetEle = null
    if (_.isEmpty(mblog.retweeted_status) === false) {
      retweetEle = generateMlogRecord(mblog.retweeted_status!)
    }

    let articleRecord = mblog.article
    let articleElement = null
    if (articleRecord) {
      // 渲染文章元素
      let isExistCoverImg = articleRecord?.cover_img?.image?.url
      let coverImgEle = isExistCoverImg ? (
        <div className="main_toppic">
          <div className="picbox">
            <img node-type="articleHeaderPic" src={articleRecord?.cover_img?.image?.url} />
          </div>
        </div>
      ) : null
      articleElement = (
        <div className="WB_artical">
          <div className="article-split-line"></div>
          {coverImgEle}
          <div className="main_editor " node-type="articleContent">
            <div className="title" node-type="articleTitle">
              {articleRecord.title}
            </div>
            <div className="art-line"></div>
            <div className="WB_editor_iframe_new" node-type="contentBody">
              {/* 正文 */}
              <div className="article-content" dangerouslySetInnerHTML={{ __html: renderWeiboText(articleRecord.content) }} />
              <div className="DCI_v2 clearfix" />
            </div>
          </div>
        </div>
      )
    }
    let mblogElement = (
      <div key={CommonUtil.getUuid()} className="mblog-container" data-post-id={mblog.id}>
        <div className="card m-panel card9 weibo-member card-vip">
          <div className="card-wrap">
            <div className="card-main">
              {/*以下html结构整理自微博m站*/}
              {/*用户头像*/}
              <header className="weibo-top m-box m-avatar-box">
                <a className="m-img-box">
                  <img
                    src={mblog.user.avatar_hd}
                    data-avatar-large={mblog.user.avatar_large}
                    data-profile-image={mblog.user.profile_image_url}
                    data-archive-avatar="true"
                    alt=""
                  />
                  <i className="m-icon m-icon-goldv-static" />
                </a>
                <div className="m-box-col m-box-dir m-box-center">
                  <div className="m-text-box">
                    <a>
                      <h3 className="m-text-cut">
                        {mblog.user.screen_name} <i className="m-icon m-icon-vipl7"></i>
                      </h3>
                    </a>
                    <h4 className="m-text-cut">
                      <span className="time">
                        {weiboDay(mblog.created_timestamp_at)}
                      </span>
                    </h4>
                  </div>
                </div>
              </header>
              {/*微博正文*/}
              {/*转发文字*/}
              <article className="weibo-main">
                <div className="weibo-og">
                  <PostText post={mblog} className="weibo-text" />
                </div>
                <PostMedia pictures={pictures} video={sharedVideo ? undefined : mblog.page_info} />
                {/* 所发布文章内容 */}
                <div className="weibo-article-container">{articleElement}</div>
                {/* 所转发的微博 */}
                {retweetEle}
              </article>
              <footer className="m-ctrl-box m-box-center-a">
                <div className="m-diy-btn m-box-col m-box-center m-box-center-a m-box-center-retweet">
                  <i className="m-font m-font-forward lite-iconf lite-iconf-report" />
                  {/* 转发数 */}
                  <h4>{mblog.reposts_count}</h4>
                </div>
                <span className="m-line-gradient" />
                <div className="m-diy-btn m-box-col m-box-center m-box-center-a m-box-center-comment">
                  <i className="m-font m-font-comment  lite-iconf lite-iconf-comments" />
                  {/* 评论数 */}
                  <h4>{mblog.comments_count}</h4>
                </div>
                <span className="m-line-gradient" />
                <div className="m-diy-btn m-box-col m-box-center m-box-center-a m-box-center-agree">
                  <i className="m-icon m-icon-like lite-iconf lite-iconf-like" />
                  {/* 点赞数 */}
                  <h4>{mblog.attitudes_count}</h4>
                </div>
              </footer>
            </div>
          </div>
        </div>
        <hr />
      </div>
    )
    return mblogElement
  }

  /**
   * 生成页面底部的导航action
   * @returns
   */
  static generateFooterGuideAction(
    param: {
      backUrl: string
      nextUrl: string
      indexUrl: string
    } = {
      backUrl: '#',
      nextUrl: '#',
      indexUrl: '#',
    },
  ) {
    return (
      <div key="footer-guide">
        <div className="footer-container">
          <div className={`action action-go-back ${param.backUrl === '#' ? 'action-disable' : ''}`}>
            <a href={param.backUrl || '#'}>上一页</a>
          </div>
          <span className="gradient"></span>
          <div className="action action-go-category">
            <a href={param.indexUrl || '#'}>目录</a>
          </div>
          <span className="gradient"></span>
          <div className={`action action-go-next ${param.nextUrl === '#' ? 'action-disable' : ''}`}>
            <a href={param.nextUrl || '#'}>下一页</a>
          </div>
        </div>
        <div className="footer-container-placeholder"></div>
      </div>
    )
  }

  static renderToString(contentElement: React.ReactElement<any>) {
    return ReactDomServer.renderToString(contentElement)
  }
}
export default Base
