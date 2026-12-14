import { defineConfig } from 'vitepress'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { dshAnalytics } from './dsh-analytics/build.mjs'
import { siteRelease } from '../../script/electron-feed.mjs'

const skillName = 'diagnostic-logging'
const skillPath = `/skills/${skillName}.zip`

function skillZip() {
  // 只分发可公开的指令、界面信息和脱敏案例，避免打包本地排障材料。
  const files = ['SKILL.md', 'agents/openai.yaml', 'references/examples.md']
  return zipSync(Object.fromEntries(files.map(file => {
    const entry = `${skillName}/${file}`
    return [entry, readFileSync(new URL(`../../skills/${entry}`, import.meta.url))]
  })), { mtime: new Date(1980, 0, 1) })
}

// 在线试读与下载使用同一个静态样书。站点构建无需启动插件或浏览器。
const bookPath = '/showcase/book/'
const reference = [
  { text: '异常速查', link: '/guide/exceptions' },
  { text: '备份与导出规则', link: '/guide/rules' },
  { text: '常见问题', link: '/guide/faq' },
]
const types = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', txt: 'text/plain; charset=utf-8',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp',
}
function sampleBook() {
  const bytes = readFileSync(new URL('../public/showcase/sample-book.zip', import.meta.url))
  const files = unzipSync(bytes, { filter: ({ name }) =>
    /^(?:index\.html|html\/\d{4}-\d{2}-\d{2}\.html|(?:image|css)\/[\w-]+\.\w+|credits\.txt)$/.test(name) })
  if (!files['index.html']) throw new Error('示例电子书缺少目录页')
  return files
}

export default defineConfig({
  lang: 'zh-CN',
  title: '稳部落',
  description: '用稳部落 Windows、macOS 桌面版或 DeepSeek Harness 插件备份微博，浏览本地档案，导出可搜索正文的 PDF 或离线 HTML 电子书。',
  appearance: false,
  transformPageData(page) {
    if (page.relativePath === 'desktop.md' || page.relativePath === 'index.md') {
      page.frontmatter.release = siteRelease(new URL('../public/version.json', import.meta.url))
    } else if (page.relativePath === 'guide/install.md') {
      page.frontmatter.dshDownload = siteRelease(new URL('../public/version.json', import.meta.url)).downloads.dsh
    }
  },
  buildEnd({ outDir }) {
    const zipPath = join(outDir, skillPath)
    mkdirSync(dirname(zipPath), { recursive: true })
    writeFileSync(zipPath, skillZip())
    for (const [name, data] of Object.entries(sampleBook())) {
      const destination = join(outDir, bookPath, name)
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, data)
    }
  },
  vite: {
    plugins: [dshAnalytics(), {
      name: 'stablog-skill-download',
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url?.split('?')[0] !== skillPath ||
            (request.method !== 'GET' && request.method !== 'HEAD')) return next()
          const bytes = skillZip()
          response.setHeader('Content-Type', 'application/zip')
          response.setHeader('Content-Disposition', `attachment; filename="${skillName}.zip"`)
          response.setHeader('Content-Length', bytes.length)
          response.end(request.method === 'HEAD' ? undefined : bytes)
        })
      },
    }, {
      name: 'stablog-sample-book',
      configureServer(server) {
        const files = sampleBook()
        server.middlewares.use(bookPath, (request, response, next) => {
          const name = request.url?.slice(1).split('?')[0] || 'index.html'
          const type = types[name.split('.').at(-1) as keyof typeof types]
          if (!type || !Object.hasOwn(files, name)) return next()
          response.setHeader('Content-Type', type)
          response.end(files[name])
        })
      },
    }],
  },
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
  ],
  sitemap: { hostname: 'https://stablog.yaozeyuan.online' },
  themeConfig: {
    logo: '/favicon.svg',
    nav: [
      { text: '首页', link: '/' },
      { text: '下载与安装', link: '/desktop' },
      { text: '使用指南', link: '/guide/install', activeMatch: '^/guide/(install|backup|archive)' },
      { text: '排版预览', link: '/preview' },
      { text: '规则与排障', items: reference, activeMatch: '^/guide/(exceptions|rules|faq)' },
      { text: 'Skills', link: '/skills/' },
      { text: '更新日志', link: '/changelog' },
    ],
    sidebar: {
      '/guide/': [
        {
          text: '使用指南',
          items: [
            { text: '安装与登录', link: '/guide/install' },
            { text: '备份微博', link: '/guide/backup' },
            { text: '浏览档案与导出', link: '/guide/archive' },
          ],
        },
        { text: '规则与排障', items: reference },
      ],
    },
    outline: { level: [2, 3], label: '本页目录' },
    docFooter: { prev: '上一篇', next: '下一篇' },
    sidebarMenuLabel: '文档目录',
    returnToTopLabel: '返回顶部',
    skipToContentLabel: '跳到正文',
    search: {
      provider: 'local',
      options: {
        miniSearch: {
          options: {
            tokenize: (text: string) => {
              if (!Intl.Segmenter) return text.split(/[\s\p{P}]+/u)
              const words = new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment(text)
              return Array.from(words).filter(word => word.isWordLike).map(word => word.segment)
            },
          },
        },
        translations: {
          button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
          modal: {
            displayDetails: '显示详情',
            resetButtonTitle: '清空搜索',
            backButtonTitle: '关闭搜索',
            noResultsText: '没有找到相关内容',
            footer: {
              selectText: '打开', selectKeyAriaLabel: '回车',
              navigateText: '切换', navigateUpKeyAriaLabel: '向上', navigateDownKeyAriaLabel: '向下',
              closeText: '关闭', closeKeyAriaLabel: 'Esc',
            },
          },
        },
      },
    },
    notFound: {
      title: '找不到这一页',
      quote: '可以从首页重新进入使用指南。',
      linkText: '回到首页',
      linkLabel: '回到首页',
    },
  },
})
