import fs from 'node:fs'
import { copyFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import Base from '../base'
import { cacheArchiveImage, isDefaultWeiboAvatar, isNonemptyFile } from '../../library/archive-image-cache'
import { isEmotionUrl, readEmotion } from '../../library/weibo-emotions'
import { archiveImages, imageSources, isAvatarImage, setImageSource, replaceMissingImage } from '../../library/archive-image-markup'
import PathConfig from '../../config/path'
import TypeTaskConfig from '../../type/namespace/task_config'

type Element = DefaultTreeAdapterTypes.Element

const DefaultAvatar = '../image/default-avatar.gif'
const ImageBatchSize = 10

class GenerateBase extends Base {
  imageQuilty: TypeTaskConfig.imageQuilty = 'hd'
  protected workingDirectory?: string
  protected signal?: AbortSignal
  private readonly archivedImages = new Map<string, Promise<string | undefined>>()

  get htmlCachePath() {
    if (this.workingDirectory === undefined) {
      throw new Error('HTML 归档工作目录未初始化')
    }
    return this.workingDirectory
  }

  get htmlCacheHtmlPath() {
    return path.resolve(this.htmlCachePath, 'html')
  }

  get htmlCacheImgPath() {
    return path.resolve(this.htmlCachePath, 'image')
  }

  protected prepareHtmlResources() {
    this.archivedImages.clear()
    fs.mkdirSync(this.htmlCacheHtmlPath, { recursive: true })
    const resources = {
      css: ['bootstrap.css', 'customer.css', 'markdown.css', 'normalize.css'],
      font: ['iconfont.ttf'],
      image: ['cover.jpg', 'kanshan.png', 'sprite.svg', 'default-avatar.gif'],
    }
    for (const [directory, filenames] of Object.entries(resources)) {
      const destination = path.join(this.htmlCachePath, directory)
      fs.mkdirSync(destination, { recursive: true })
      for (const filename of filenames) {
        fs.copyFileSync(path.join(PathConfig.resourcePath, directory, filename), path.join(destination, filename))
      }
    }
  }

  async processContent(content: string) {
    const document = parse(content)
    const images = [...archiveImages(document)]
    for (let index = 0; index < images.length; index += ImageBatchSize) {
      this.signal?.throwIfAborted()
      await Promise.all(images.slice(index, index + ImageBatchSize).map(image => this.localizeImage(image)))
    }
    return serialize(document)
  }

  private async localizeImage(image: Element) {
    const sources = imageSources(image)
    if (this.imageQuilty === 'none') {
      replaceMissingImage(image, { omit: true })
      return
    }

    let localSource: string | undefined
    for (const source of new Set(sources)) {
      localSource = await this.localImage(source)
      if (localSource) break
    }
    localSource ??= isAvatarImage(image) ? DefaultAvatar : undefined
    if (!localSource) {
      replaceMissingImage(image)
      return
    }

    setImageSource(image, localSource)
  }

  private async localImage(source: string) {
    this.signal?.throwIfAborted()
    if (/^data:image\//i.test(source)) return source
    if (isEmotionUrl(source)) {
      let result = this.archivedImages.get(source)
      if (!result) {
        const data = readEmotion(source)
        if (!data) return
        const filename = 'emotion-' + path.basename(source)
        result = writeFile(path.join(this.htmlCacheImgPath, filename), data).then(() => '../image/' + filename)
        this.archivedImages.set(source, result)
      }
      return result
    }
    if (source.startsWith('../image/')) {
      let file: string
      try {
        file = fileURLToPath(new URL(source, pathToFileURL(path.join(this.htmlCacheHtmlPath, 'index.html'))))
      } catch {
        return
      }
      return path.dirname(file) === this.htmlCacheImgPath && await isNonemptyFile(file) ? source : undefined
    }

    const url = URL.parse(source.startsWith('//') ? `https:${source}` : source)
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
    if (isDefaultWeiboAvatar(url)) return DefaultAvatar

    const fragment = url.hash
    url.hash = ''
    const key = url.href
    let image = this.archivedImages.get(key)
    if (!image) {
      image = this.archiveImage(url)
      this.archivedImages.set(key, image)
    }
    const archived = await image
    if (archived) return archived + fragment
  }

  private async archiveImage(url: URL) {
    const cached = await cacheArchiveImage(url, this.signal)
    if (!cached) return
    this.signal?.throwIfAborted()
    const filename = path.basename(cached)
    await copyFile(cached, path.join(this.htmlCacheImgPath, filename))
    return `../image/${filename}`
  }
}

export default GenerateBase
