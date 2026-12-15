// The preview lives in a sandboxed srcdoc frame. Only the parent workbench
// opens dialogs, and only with paths issued by its own archive image service.
const imagePath = /^\/archive-images\/[a-f0-9]{64}$/
const selector = 'a[href^="/archive-images/"], img[role="button"][aria-haspopup="dialog"]'

function source(element: Element) {
  return element.getAttribute(element.localName === 'a' ? 'href' : 'src') ?? ''
}

export function imageGroup(trigger: Element) {
  return collectGroup(trigger, selector, item => {
    const path = source(item)
    return imagePath.test(path) ? path : ''
  })
}

export function collectGroup(trigger: Element, targets: string, getPath: (item: Element) => string) {
  // A linked thumbnail and its full-size target represent a single picture.
  // Keep the original post, repost and article galleries separate.
  const group = trigger.closest('.weibo-img-list-container, .weibo-article-container, .WB_artical, .weibo-text')
  const items = group ? [...group.querySelectorAll(targets)] : [trigger]
  const paths = [...new Set(items.map(getPath).filter(Boolean))]
  return { paths, index: paths.indexOf(getPath(trigger)) }
}

export function showImage(trigger: Element) {
  showGallery(trigger, imageGroup(trigger))
}

// Both readers use this static template. Never interpolate post content or image paths into it.
function createViewer() {
  const template = document.createElement('template')
  template.innerHTML = `
  <dialog id="image-viewer" aria-labelledby="image-title">
    <header>
      <h2 id="image-title">图片预览</h2>
      <span id="image-size"></span>
      <button type="button" id="image-zoom" aria-pressed="false">放大</button>
      <button type="button" id="image-close" aria-label="关闭图片预览" title="关闭（Esc）" autofocus>
        <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6 18 18M18 6 6 18"/></svg>
      </button>
    </header>
    <div id="image-stage">
      <div id="image-message">
        <p id="image-status" role="status"></p>
        <button type="button" id="image-retry" hidden>重新加载</button>
      </div>
    </div>
    <div id="image-navigation" hidden>
      <button type="button" id="image-previous" aria-label="上一张" title="上一张（←）"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg></button>
      <span id="image-position" aria-live="polite"></span>
      <button type="button" id="image-next" aria-label="下一张" title="下一张（→）"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></button>
    </div>
  </dialog>`
  const dialog = template.content.firstElementChild as HTMLDialogElement
  document.body.append(dialog)
  return dialog
}

export function showGallery(trigger: Element, { paths, index }: ReturnType<typeof collectGroup>) {
  if (index < 0) return
  const dialog = document.querySelector<HTMLDialogElement>('body > #image-viewer') ?? createViewer()
  if (dialog.open) return
  const stage = dialog.querySelector<HTMLElement>('#image-stage')!
  const size = dialog.querySelector<HTMLElement>('#image-size')!
  const zoom = dialog.querySelector<HTMLButtonElement>('#image-zoom')!
  const message = dialog.querySelector<HTMLElement>('#image-message')!
  const status = dialog.querySelector<HTMLElement>('#image-status')!
  const retry = dialog.querySelector<HTMLButtonElement>('#image-retry')!
  const navigation = dialog.querySelector<HTMLElement>('#image-navigation')!
  const position = dialog.querySelector<HTMLElement>('#image-position')!
  const previous = dialog.querySelector<HTMLButtonElement>('#image-previous')!
  const next = dialog.querySelector<HTMLButtonElement>('#image-next')!
  const controller = new AbortController()
  const options = { signal: controller.signal }
  let current = index
  let picture: HTMLImageElement
  let zoomed = false

  function reset() {
    if (picture) {
      picture.onload = picture.onerror = null
      picture.removeAttribute('src')
      picture.remove()
    }
    zoomed = false
    stage.classList.remove('zoomed')
    zoom.setAttribute('aria-pressed', 'false')
    zoom.textContent = '放大'
    zoom.disabled = true
    size.textContent = ''
  }

  function display(at: number) {
    if (at < 0 || at >= paths.length) return
    reset()
    current = at
    position.textContent = `${current + 1} / ${paths.length}`
    previous.disabled = current === 0
    next.disabled = current === paths.length - 1
    message.hidden = false
    retry.hidden = true
    status.textContent = '正在加载图片…'
    const image = picture = document.createElement('img')
    image.alt = `第 ${current + 1} 张图片`
    image.hidden = true
    image.onload = () => {
      message.hidden = true
      image.hidden = false
      zoom.disabled = false
      size.textContent = `${image.naturalWidth} × ${image.naturalHeight}`
    }
    image.onerror = () => {
      status.textContent = '图片加载失败'
      retry.hidden = false
    }
    image.onclick = toggleZoom
    stage.append(image)
    image.src = paths[current]
  }

  function toggleZoom(event: MouseEvent) {
    if (zoom.disabled) return
    const rect = picture.getBoundingClientRect()
    // Keep the point under the pointer in view. Toolbar zoom starts at the top of a tall image.
    const x = event.target === picture ? (event.clientX - rect.left) / rect.width : 0.5
    const y = event.target === picture ? (event.clientY - rect.top) / rect.height : 0
    zoomed = !zoomed
    zoom.setAttribute('aria-pressed', String(zoomed))
    zoom.textContent = zoomed ? '适应窗口' : '放大'
    stage.classList.toggle('zoomed', zoomed)
    if (zoomed) {
      picture.width = Math.max(picture.naturalWidth, Math.round(rect.width * 2))
      stage.scrollLeft = x * picture.width - stage.clientWidth / 2
      stage.scrollTop = y * picture.height - stage.clientHeight / 2
    } else {
      picture.removeAttribute('width')
    }
  }

  dialog.querySelector('#image-close')!.addEventListener('click', () => dialog.close(), options)
  stage.addEventListener('click', event => { if (event.target === stage) dialog.close() }, options)
  zoom.addEventListener('click', toggleZoom, options)
  previous.addEventListener('click', () => display(current - 1), options)
  next.addEventListener('click', () => display(current + 1), options)
  retry.addEventListener('click', () => display(current), options)
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    if (paths.length < 2) return
    event.preventDefault()
    display(current + (event.key === 'ArrowRight' ? 1 : -1))
  }, options)
  dialog.addEventListener('close', () => {
    controller.abort()
    reset()
    if (!dialog.open && trigger.isConnected) (trigger as HTMLElement).focus({ preventScroll: true })
  }, { once: true })
  navigation.hidden = paths.length === 1
  dialog.showModal()
  display(current)
}
