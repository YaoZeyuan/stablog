import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: '稳部落',
  description: '在 DeepSeek Harness 中备份微博，浏览本地档案，导出离线 HTML 电子书和可搜索正文的 PDF。',
  appearance: false,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
  ],
  sitemap: { hostname: 'https://stablog.yaozeyuan.online' },
  themeConfig: {
    logo: '/favicon.svg',
    nav: [
      { text: '首页', link: '/' },
      { text: '使用指南', link: '/guide/install', activeMatch: '^/guide/(install|backup|archive)' },
      { text: '排版预览', link: '/preview' },
      { text: '常见问题', link: '/guide/faq' },
    ],
    sidebar: {
      '/guide/': [
        {
          text: '使用指南',
          items: [
            { text: '安装与登录', link: '/guide/install' },
            { text: '备份微博', link: '/guide/backup' },
            { text: '浏览档案与导出', link: '/guide/archive' },
            { text: '常见问题', link: '/guide/faq' },
          ],
        },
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
