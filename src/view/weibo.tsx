import TypeWeibo from '../type/namespace/weibo'
import { weiboDay } from '../library/weibo-date'
import Base from './base'

export default class Weibo extends Base {
  /**
   * 生成单个问题对应的react元素
   * @param mblogRecordList
   */
  private static generateSingleItemElement(mblogRecordList: Array<TypeWeibo.TypeMblog>) {
    let mblogElementList = []
    for (let mblogRecord of mblogRecordList) {
      let mblogElement = this.generateSingleWeiboElement(mblogRecord)
      mblogElementList.push(mblogElement)
    }
    return mblogElementList
  }

  static render(
    mblogList: Array<TypeWeibo.TypeMblog>,
    renderGuideLineConfig: {
      renderGuideLine: boolean
      beforeRecord?: TypeWeibo.TypeWeiboListByDay
      nextRecord?: TypeWeibo.TypeWeiboListByDay
    } = {
      renderGuideLine: false,
    },
  ) {
    const title = weiboDay(mblogList[0].created_timestamp_at)
    let mblogElementList = this.generateSingleItemElement(mblogList)

    if (renderGuideLineConfig.renderGuideLine) {
      const { beforeRecord, nextRecord } = renderGuideLineConfig
      const guideEle = this.generateFooterGuideAction({
        backUrl: beforeRecord ? `./${beforeRecord.title}.html` : '#',
        indexUrl: './index.html',
        nextUrl: nextRecord ? `./${nextRecord.title}.html` : '#',
      })
      mblogElementList.push(guideEle)
    }

    let pageElement = this.generatePageElement(title, mblogElementList)
    return this.renderToString(pageElement)
  }

}
