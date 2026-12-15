import assert from 'node:assert/strict'
import test from 'node:test'
import { imageGroup, showImage } from '../../dist/workbench/web/image-viewer.js'

const first = '/archive-images/' + 'a'.repeat(64)
const second = '/archive-images/' + '2'.repeat(64)
const trigger = (path, localName = 'img') => ({
  localName, closest: () => null,
  getAttribute: name => name === (localName === 'a' ? 'href' : 'src') ? path : null,
})

test('the gallery accepts only local archive images and groups distinct originals in source order', () => {
  const link = trigger(second, 'a')
  const items = [trigger(first), trigger(first, 'a'), trigger('https://wx2.sinaimg.cn/large/p.jpg'), link]
  link.closest = () => ({ querySelectorAll: () => items })
  assert.deepEqual(imageGroup(link), { paths: [first, second], index: 1 })
  const cover = trigger(first)
  const illustration = trigger(second)
  illustration.closest = selectors => selectors.split(', ').includes('.weibo-article-container')
    ? { querySelectorAll: () => [cover, illustration] } : null
  assert.deepEqual(imageGroup(illustration), { paths: [first, second], index: 1 })
  for (const invalid of ['/api/state', '/image/sprite.svg', '/emotions/icon.gif', first + '?url=bad', 'javascript:alert(1)']) {
    assert.equal(imageGroup(trigger(invalid)).index, -1)
  }
})

test('the workbench image dialog supports zoom, navigation, retry and cleanup without opening a tab', t => {
  class Control extends EventTarget {
    classList = { toggle() {}, remove() {} }
    setAttribute(name, value) { this[name] = value }
    click() { this.dispatchEvent(new Event('click')) }
  }
  const controls = new Map()
  const dialog = new Control()
  dialog.querySelector = selector => {
    if (!controls.has(selector)) controls.set(selector, new Control())
    return controls.get(selector)
  }
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')) }
  const control = id => dialog.querySelector('#image-' + id)
  let current
  control('stage').append = image => { current = image }
  const previous = globalThis.document
  t.after(() => {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  })
  globalThis.document = {
    querySelector: () => dialog,
    createElement: () => ({
      naturalWidth: 1080, naturalHeight: 1920, height: 1920,
      getBoundingClientRect: () => ({ width: 360, height: 640 }),
      removeAttribute(name) { delete this[name] },
      remove() { current = undefined },
    }),
  }
  const start = trigger(first, 'a')
  const group = [start, trigger(second)]
  let focused = false
  start.isConnected = true
  start.focus = () => { focused = true }
  start.closest = () => ({ querySelectorAll: () => group })
  showImage(start)
  assert.equal(dialog.open, true)
  assert.equal(current.src, first)
  current.onload()
  assert.equal(control('position').textContent, '1 / 2')
  assert.equal(control('size').textContent, '1080 × 1920')
  control('zoom').click()
  assert.equal(current.width, 1080)
  control('zoom').click()
  assert.equal(current.width, undefined)
  control('zoom').click()
  const right = Object.assign(new Event('keydown'), { key: 'ArrowRight' })
  dialog.dispatchEvent(right)
  assert.equal(current.src, second)
  assert.equal(control('zoom')['aria-pressed'], 'false')
  assert.equal(control('zoom').textContent, '放大')
  assert.equal(control('position').textContent, '2 / 2')
  assert.equal(control('next').disabled, true)
  current.onerror()
  assert.equal(control('retry').hidden, false)
  const broken = current
  control('retry').click()
  assert.notEqual(current, broken)
  assert.equal(current.src, second)
  current.onload()
  dialog.dispatchEvent(Object.assign(new Event('keydown'), { key: 'ArrowLeft' }))
  assert.equal(current.src, first)
  control('next').click()
  assert.equal(current.src, second)
  control('previous').click()
  assert.equal(current.src, first)
  control('close').click()
  assert.equal(focused, true)
  assert.equal(dialog.open, false)
  assert.equal(current, undefined)
  control('next').click()
  assert.equal(current, undefined)
})
