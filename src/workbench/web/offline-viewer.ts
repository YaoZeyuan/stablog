import { collectGroup, showGallery } from './image-viewer.js'

const triggerSelector = 'button.archive-photo-thumb, button.archive-photo-link, img[aria-haspopup="dialog"]'

// Only follow files inside this volume. For photo links the inline image is often just an icon.
function localPhoto(item: Element) {
  const target = item.getAttribute('popovertarget')
  const image = target ? document.getElementById(target)?.querySelector('img') : item
  const src = image?.getAttribute('src') ?? ''
  return /^\.\.\/image\/[\w-]+(?:\.\w+)?(?:#.*)?$/.test(src) ? src : ''
}

function enableGallery() {
  const reader = document.querySelector('#archive-preview > .container')
  if (!reader) return
  reader.classList.add('has-gallery')
  for (const img of reader.querySelectorAll<HTMLImageElement>('img')) {
    if (img.closest('a, button') || img.matches('.wb-emoticon, .icon-link, .video-img') || !localPhoto(img)) continue
    img.tabIndex = 0
    img.setAttribute('role', 'button')
    img.setAttribute('aria-haspopup', 'dialog')
    img.setAttribute('aria-label', img.alt ? '放大图片，' + img.alt : '放大图片')
  }

  function open(event: Event) {
    const trigger = event.target instanceof Element && event.target.closest(triggerSelector)
    if (!trigger) return
    const group = collectGroup(trigger, triggerSelector, localPhoto)
    if (group.index < 0) return
    showGallery(trigger, group)
    event.preventDefault()
  }
  reader.addEventListener('click', open)
  reader.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.target instanceof HTMLImageElement && (event.key === 'Enter' || event.key === ' ')) open(event)
  })
}

if (typeof HTMLDialogElement !== 'undefined' && HTMLDialogElement.prototype.showModal) enableGallery()
