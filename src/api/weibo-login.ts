// 登录校验和列表请求都可能在 HTTP 200 时返回未登录提示，甚至同时带有空列表。
export function requiresWeiboLogin(body: { data?: { login?: unknown }; msg?: unknown; message?: unknown }) {
  const login = body?.data?.login
  if (login === false || login === 0) return true
  const message = String(body?.msg ?? body?.message ?? '')
  return /未登录|请.*登录|登录(?:状态)?已?(?:失效|过期)|cookie.*(?:失效|过期)/i.test(message)
    || /^(?:login|login first)$|(?:please|need|not|to)[ _-]?log(?:ged)?[ _-]?in|login[ _-]?(?:required|expired)/i.test(message)
}
