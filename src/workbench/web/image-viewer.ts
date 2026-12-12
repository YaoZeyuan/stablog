// The preview lives in a sandboxed srcdoc frame. Only the parent workbench
// opens dialogs, and only with paths issued by its own archive image service.
const imagePath = /^\/archive-images\/[a-f0-9]{64}$/
const selector = 'a[href^="/archive-images/"], img[role="button"][aria-haspopup="dialog"]'

function source(element: Element) {
  return element.getAttribute(element.localName === 'a' ? 'href' : 'src') ?? ''
}

export function imageGroup(trigger: Element) {
  // A linked thumbnail and its full-size target represent a single picture.
  // Keep the original post, repost and article galleries separate.
  const group = trigger.closest('.weibo-img-list-container, .WB_artical, .weibo-text')
  const items = group ? [...group.querySelectorAll(selector)] : [trigger]
  const paths = [...new Set(items.map(source).filter(path => imagePath.test(path)))]
  return { paths, index: paths.indexOf(source(trigger)) }
}

export function showImage(trigger: Element) {
  const { paths, index } = imageGroup(trigger)
  const dialog = document.querySelector<HTMLDialogElement>('#image-viewer')!
  if (index < 0 || dialog.open) return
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
    if (zoomed || paths.length < 2) return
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
