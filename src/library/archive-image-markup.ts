import { defaultTreeAdapter as tree, type DefaultTreeAdapterTypes } from 'parse5'

type Element = DefaultTreeAdapterTypes.Element
type ParentNode = DefaultTreeAdapterTypes.ParentNode

const ImageSourceAttributes = [
  'data-src', 'data-original', 'data-lazy-src', 'src', 'data-avatar-large', 'data-profile-image',
]
const ImageSrcsetAttributes = ['srcset', 'data-srcset']
const ReplacedImageAttributes = new Set([...ImageSourceAttributes, ...ImageSrcsetAttributes, 'sizes', 'data-archive-avatar'])

function attribute(element: Element, name: string) {
  return element.attrs.find(attr => attr.name === name && !attr.namespace)?.value.trim() ?? ''
}

function sourcesFromSet(element: Element, name: string) {
  const sources: string[] = []
  let candidates = attribute(element, name)
  while ((candidates = candidates.replace(/^[,\s]+/, ''))) {
    const url = candidates.match(/^\S+/)![0]
    sources.push(url.replace(/,+$/, ''))
    candidates = candidates.slice(url.length)
    if (!url.endsWith(',')) {
      const next = candidates.indexOf(',')
      if (next === -1) break
      candidates = candidates.slice(next + 1)
    }
  }
  return sources
}

export function* imageElements(parent: ParentNode): Generator<Element> {
  for (const child of [...parent.childNodes]) {
    if (!tree.isElementNode(child)) continue
    if (child.tagName === 'script' || child.tagName === 'noscript') {
      tree.detachNode(child)
    } else if (child.tagName === 'img' && child.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      yield child
    } else {
      yield* imageElements(child)
    }
  }
}

export function imageSources(image: Element) {
  const sources = ImageSourceAttributes.map(name => attribute(image, name))
  sources.push(...ImageSrcsetAttributes.flatMap(name => sourcesFromSet(image, name)))
  const parent = image.parentNode
  if (parent && tree.isElementNode(parent) && parent.tagName === 'picture') {
    for (const child of [...parent.childNodes]) {
      if (tree.isElementNode(child) && child.tagName === 'source') {
        sources.push(...ImageSrcsetAttributes.flatMap(name => sourcesFromSet(child, name)))
        tree.detachNode(child)
      }
    }
  }
  return sources.filter(Boolean)
}

export function isAvatarImage(image: Element) {
  return attribute(image, 'data-archive-avatar') === 'true'
}

export function setImageSource(image: Element, source: string) {
  image.attrs = image.attrs.filter(attr => !ReplacedImageAttributes.has(attr.name))
  image.attrs.push({ name: 'src', value: source })
}

export function replaceMissingImage(image: Element) {
  const placeholder = tree.createElement('span', image.namespaceURI, [
    { name: 'class', value: 'archive-image-unavailable' },
    { name: 'role', value: 'img' },
    { name: 'aria-label', value: attribute(image, 'alt') || '图片不可用' },
  ])
  tree.insertText(placeholder, '[图片不可用]')
  tree.insertBefore(image.parentNode!, placeholder, image)
  tree.detachNode(image)
}
