import Base from '../base'
import http from '../../library/http'
import md5 from 'md5'
import url from 'url'
import _ from 'lodash'
import fs from 'node:fs'
import path from 'path'
import decodeHtml from 'decode-html'
import PathConfig from '../../config/path'
import CommonUtil from '../../library/util/common'
import logger from '../../library/logger'
import StringUtil from '../../library/util/string'
import TypeTaskConfig from '../../type/namespace/task_config'

class GenerateBase extends Base {
  imageQuilty: TypeTaskConfig.imageQuilty = 'hd'

  imgUriPool: Set<string> = new Set()

  protected workingDirectory?: string
  protected signal?: AbortSignal

  get htmlCachePath() {
    if (this.workingDirectory === undefined) {
      throw new Error('HTML 归档工作目录未初始化')
    }
    return this.workingDirectory
  }
  get htmlCacheHtmlPath() {
    return path.resolve(this.htmlCachePath, 'html')
  }
  get htmlCacheCssPath() {
    return path.resolve(this.htmlCachePath, 'css')
  }

  get htmlCacheFontPath() {
    return path.resolve(this.htmlCachePath, 'font')
  }

  get htmlCacheImgPath() {
    return path.resolve(this.htmlCachePath, 'image')
  }

  static get signature() {
    return `
        Generate:Base
        `
  }

  static get description() {
    return '生成电子书'
  }

  protected prepareHtmlResources() {
    for (const directory of [
      PathConfig.imgCachePath, this.htmlCacheHtmlPath, this.htmlCacheCssPath,
      this.htmlCacheFontPath, this.htmlCacheImgPath,
    ]) {
      fs.mkdirSync(directory, { recursive: true })
    }
  }

  processContent(content: string) {
    let that = this
    // 删除noscript标签内的元素
    function removeUselessEle(rawHtml: string) {
      // 规范br标签
      rawHtml = _.replace(rawHtml, /<\/br>/g, '')
      rawHtml = _.replace(rawHtml, /<br>/g, '<br/>')
      // 修复跳转链接
      rawHtml = _.replace(rawHtml, /href="\/\/link.zhihu.com'/g, 'href="https://link.zhihu.com') // 修复跳转链接
      // 移除noscript标签
      rawHtml = _.replace(rawHtml, /\<noscript\>.*?\<\/noscript\>/g, '')
      // 移除script标签
      rawHtml = _.replace(rawHtml, /\<script .*?\<\/script\>/g, '')
      return rawHtml
    }

    // 替换图片地址(假定所有图片都在img文件夹下)
    function replaceImgSrc(rawHtml: string, isRaw = false) {
      rawHtml = _.replace(rawHtml, /img src="data:image.+?"/g, 'img')
      // 处理图片
      const imgContentList = rawHtml.match(/<img.+?>/g)
      let processedImgContentList = []
      if (imgContentList === null) {
        // html中没有图片
        return rawHtml
      }
      // 单条rawHtml直接replace替换性能开销太大, 所以应该先拆分, 然后再整体合成一个字符串
      let rawHtmlWithoutImgContentList = rawHtml.split(/<img.+?>/g)
      for (let imgContent of imgContentList) {
        let imgSrc = _.get(imgContent.match(`(?<=src=["']).+(?=["'])`), 0, '')
        let processedImgContent = imgContent
        if (that.imageQuilty === 'none' || imgSrc === '') {
          // 无图
          processedImgContent = ''
        } else {
          if (imgSrc.startsWith('//')) {
            imgSrc = 'https:' + imgSrc
          }
          processedImgContent = `<img src="${imgSrc}"/>`
          // 统一处理图片
          //<img style='width: 1rem;height: 1rem' src='//h5.sinaimg.cn/upload/2015/09/25/3/timeline_card_small_web_default.png'>
        }
        // 支持多看内读图
        processedImgContent = `<div class="duokan-image-single">${processedImgContent}</div>`

        if (that.imageQuilty === 'none') {
          // 没有图片, 也就不需要处理了, 直接跳过即可
          processedImgContentList.push(processedImgContent)
          continue
        }

        // 将图片地址提取到图片池中
        // 将html内图片地址替换为html内的地址
        let matchImgSrc = processedImgContent.match(/(?<= src=")[^"]+/)
        let rawImgSrc = _.get(matchImgSrc, [0], '')
        // 新浪微博旧代码中, 图片地址被html encode过, 导致拿不到图片, 因此需要反解码一下
        rawImgSrc = decodeHtml(rawImgSrc)
        if (rawImgSrc.length > 0) {
          that.imgUriPool.add(rawImgSrc)
        }
        let filename = that.getImgName(rawImgSrc)
        let htmlImgUri = '../image/' + filename
        processedImgContent = _.replace(processedImgContent, rawImgSrc, htmlImgUri)

        processedImgContentList.push(processedImgContent)
      }
      // 拼接 rawHtmlWithoutImgContentList 和 processImgContentList 成 rawHtml
      let strMergeList = []
      for (let index = 0; index < rawHtmlWithoutImgContentList.length; index++) {
        strMergeList.push(rawHtmlWithoutImgContentList[index])
        strMergeList.push(_.get(processedImgContentList, [index], ''))
      }
      let processedHtml = strMergeList.join('')
      return processedHtml
    }
    content = removeUselessEle(content)
    let tinyContentList = content.split(`<div data-key='single-page'`).map(value => {
      return replaceImgSrc(value)
    })
    content = tinyContentList.join(`<div data-key='single-page'`)
    return content
  }

  /**
   * 下载图片
   */
  async downloadImg() {
    let index = 0
    for (let src of this.imgUriPool) {
      if (this.signal?.aborted) {
        break
      }
      index++
      let filename = this.getImgName(src)
      if (!filename) {
        continue
      }
      let cacheUri = path.resolve(PathConfig.imgCachePath, filename)
      // 检查缓存中是否有该文件
      if (fs.existsSync(cacheUri)) {
        this.log(`[第${index}张图片]-0-将第${index}/${this.imgUriPool.size}张图片已存在,自动跳过`)
        continue
      }

      // 分批下载
      this.log(`[第${index}张图片]-0-将第${index}/${this.imgUriPool.size}张图片添加到任务队列中`)
      await CommonUtil.asyncAppendPromiseWithDebounce(this.asyncDownloadImg(index, src, cacheUri))
    }
    this.log(`清空任务队列`)
    await CommonUtil.asyncAppendPromiseWithDebounce(this.emptyPromiseFunction(), true)
    this.signal?.throwIfAborted()
    this.log(`所有图片下载完毕`)
  }

  private async asyncDownloadImg(index: number, src: string, cacheUri: string) {
    await CommonUtil.asyncSleep(1)
    // 确保下载日志可以和下载成功的日志一起输出, 保证日志完整性, 方便debug
    this.log(`[第${index}张图片]-1-准备下载第${index}/${this.imgUriPool.size}张图片, src => ${src}`)
    let imgContent = await http.downloadImg(src).catch(e => {
      this.log(`[第${index}张图片]-1-2-第${index}/${this.imgUriPool.size}张图片下载失败, 自动跳过`)
      this.log(`[第${index}张图片]-1-3-错误原因 =>`, e.message)
      return ''
    })
    if (imgContent === '') {
      this.log(`[第${index}张图片]-1-4-下载失败, 图片内容为空`)
      return
    }
    this.log(`[第${index}张图片]-2-第${index}/${this.imgUriPool.size}张图片下载完成, src => ${src}`)
    // 调用writeFileSync时间长了之后可能会卡在这上边, 导致程序无响应, 因此改用promise试一下
    this.log(`[第${index}张图片]-3-准备写入文件:${cacheUri}`)
    await CommonUtil.asyncSleep(10)
    fs.writeFileSync(cacheUri, imgContent)
    this.log(`[第${index}张图片]-4-第${index}/${this.imgUriPool.size}张图片储存完毕`)
  }

  async asyncCopyImgToCache(imgCachePath: string) {
    let index = 0
    for (let src of this.imgUriPool) {
      this.signal?.throwIfAborted()
      index++
      let filename = this.getImgName(src)
      // 避免文件名不存在的情况
      if (filename === '') {
        continue
      }
      let imgCacheUri = path.resolve(PathConfig.imgCachePath, filename)
      let imgToUri = path.resolve(imgCachePath, filename)
      if (fs.existsSync(imgCacheUri)) {
        fs.copyFileSync(imgCacheUri, imgToUri)
        this.log(`第${index}/${this.imgUriPool.size}张图片复制完毕`)
      } else {
        this.log(`第${index}/${this.imgUriPool.size}张图片不存在, 自动跳过`)
        this.log(`src => ${src}`)
      }
      if (index % 100 === 0) {
        // 每复制100张图片休眠0.1秒, 避免页面因快速复制卡死
        await CommonUtil.asyncSleep(1000 * 0.1)
      }
    }
    this.log(`全部图片复制完毕`)
  }

  copyStaticResource() {
    // css
    for (let filename of ['bootstrap.css', 'customer.css', 'markdown.css', 'normalize.css']) {
      let copyFromUri = path.resolve(PathConfig.resourcePath, 'css', filename)
      let copyToUri = path.resolve(this.htmlCacheCssPath, filename)
      fs.copyFileSync(copyFromUri, copyToUri)
    }
    // font
    for (let filename of ['iconfont.ttf']) {
      let copyFromUri = path.resolve(PathConfig.resourcePath, 'font', filename)
      let copyToUri = path.resolve(this.htmlCacheFontPath, filename)
      fs.copyFileSync(copyFromUri, copyToUri)
    }
    // 图片资源
    for (let filename of ['cover.jpg', 'kanshan.png', 'sprite.svg']) {
      let copyFromUri = path.resolve(PathConfig.resourcePath, 'image', filename)
      let copyToUri = path.resolve(this.htmlCacheImgPath, filename)
      fs.copyFileSync(copyFromUri, copyToUri)
    }

    // 设置封面
    let coverCopyFromUri = path.resolve(PathConfig.resourcePath, 'image', 'cover.jpg')
    let coverCopyToUri = path.resolve(this.htmlCacheImgPath, 'cover.jpg')
    fs.copyFileSync(coverCopyFromUri, coverCopyToUri)
  }

  async asyncProcessStaticResource() {
    this.log(`内容列表预处理完毕, 准备下载图片`)
    // 下载图片
    this.log(`开始下载图片, 共${this.imgUriPool.size}张待下载`)
    await this.downloadImg()
    this.log(`图片下载完毕`)
    this.log(`将图片从图片池复制到电子书文件夹中`)
    await this.asyncCopyImgToCache(this.htmlCacheImgPath)
    this.log(`图片复制完毕`)

    this.log(`复制静态资源`)
    this.copyStaticResource()
    this.log(`静态资源复制完毕`)
  }
  /**
   * 根据图片地址生成图片名
   * @param src
   */
  getImgName(src: string) {
    // 直接将路径信息md5
    let filename = ''
    try {
      let srcMd5 = md5(src)
      let urlObj = new url.URL(src)
      let pathname = urlObj.pathname
      if (path.extname(pathname) === '') {
        // 避免没有后缀名
        pathname = `${pathname}.jpg`
      }
      if (pathname.length > 50) {
        // 文件名不能过长, 否则用户无法直接删除该文件
        pathname = pathname.substr(pathname.length - 50, 50)
      }
      filename = StringUtil.encodeFilename(`${srcMd5}_${pathname}`)
    } catch (e) {
      // 非url, 不需要进行处理, 返回空即可
      logger.warn(`[警告]传入值src:${src}不是合法url, 将返回空filename`)
    }
    return filename
  }
}

export default GenerateBase
