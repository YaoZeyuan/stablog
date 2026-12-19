import { PDFDocument } from 'pdf-lib'
import type { Browser } from 'playwright'

type CoverDetails = { authorName: string; first: string; last: string }
export type PrintCover = (details: CoverDetails) => Promise<PDFDocument>

// 单独复用一个离线页面，避免合卷时改动仍在分批打印的微博正文。
export async function createCoverPrinter(browser: Browser): Promise<PrintCover> {
  const page = await browser.newPage({
    locale: 'zh-CN', serviceWorkers: 'block', offline: true, javaScriptEnabled: false,
  })
  await page.emulateMedia({ media: 'print' })
  await page.goto(new URL('../public/pdf-cover.html', import.meta.url).href)
  await page.evaluate(() => Promise.all(Array.from(document.images, image => image.decode())))

  return async details => {
    await page.evaluate(async ({ authorName, first, last }) => {
      const account = document.getElementById('account')
      account.textContent = authorName
      const dates = first === last ? first : first + ' — ' + last
      document.querySelector('.dates span').textContent = dates.replaceAll('-', '.')
      account.style.removeProperty('font-size')
      await document.fonts.ready
      // 给打印时的字体取整留出余量，超长昵称最多显示四行。
      for (const size of [60, 52, 44, 36, 28, 26]) {
        if (account.offsetHeight <= 132) break
        account.style.fontSize = size + 'px'
      }
    }, details)
    const bytes = await page.pdf({ preferCSSPageSize: true, printBackground: true, tagged: true })
    const cover = await PDFDocument.load(bytes, { updateMetadata: false })
    if (cover.getPageCount() !== 1) throw new Error('PDF 封面排版超出一页')
    return cover
  }
}

// 正文书签已指向对应的页面对象，插入封面后仍能准确跳转，正文页码也从 01 开始。
export async function prependCover(pdf: PDFDocument, cover: PDFDocument) {
  const [page] = await pdf.copyPages(cover, [0])
  pdf.insertPage(0, page)
}
