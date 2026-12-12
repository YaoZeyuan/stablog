// 事件中只放列表、用户、长文和文章的摘要，避免一页微博挤掉最近的断点记录。
export function responseSummary(raw: string, parsed?: unknown) {
  const bytes = Buffer.byteLength(raw)
  if (!bytes) return { format: 'empty', bytes }
  if (parsed === undefined) {
    try { parsed = JSON.parse(raw) } catch { return { format: 'text', bytes, preview: raw.slice(0, 512) } }
  }
  const fields = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const scalar = (value: unknown) => {
    if (typeof value === 'string') return value.length > 512 ? value.slice(0, 512) + '…' : value
    if (typeof value === 'number' || typeof value === 'boolean') return value
  }
  const json = fields(parsed)
  const data = fields(json.data)
  const text = data.longTextContent ?? data.content ?? data.article ?? json.text_raw ?? json.text
  return {
    format: 'json', bytes, ok: scalar(json.ok), code: scalar(json.code), message: scalar(json.msg ?? json.message),
    total: scalar(data.total), listCount: Array.isArray(data.list) ? data.list.length : undefined,
    uid: scalar(fields(data.user).idstr), idstr: scalar(json.idstr), title: scalar(data.title),
    textLength: typeof text === 'string' ? text.length : undefined,
  }
}

/** 原样记录出错的标量字段，关联最近一层的微博 ID。完整对象在响应原文中。 */
export function fieldEvidence(body: unknown, path: PropertyKey[]) {
  let value = body
  let recordId: string | undefined
  for (const key of path) {
    if (!value || typeof value !== 'object') {
      value = undefined
      break
    }
    if ('idstr' in value && typeof value.idstr === 'string' && ('mblogid' in value || 'mid' in value || 'created_at' in value)) {
      recordId = value.idstr
    }
    value = Object.hasOwn(value, key) ? value[key] : undefined
  }
  const fieldValue = value === undefined ? '（缺少此字段）'
    : Array.isArray(value) ? `数组（${value.length} 项）`
    : value !== null && typeof value === 'object' ? '对象'
    : typeof value === 'string' && value.length > 512 ? value.slice(0, 512) + '…' : value
  return { fieldValue, recordId }
}
