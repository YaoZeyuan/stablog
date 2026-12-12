import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { TypeWeiboListByDay } from '../type/namespace/weibo'

type Month = { id: string; count: number; dates: Map<string, number> }
type Year = { id: string; count: number; months: Map<string, Month> }

const weekdays = ['一', '二', '三', '四', '五', '六', '日']
const policy = "default-src 'none'; script-src 'none'; style-src 'self' file:; base-uri 'none'; form-action 'none'; object-src 'none'"

function renderMonth(month: Month) {
  const [year, number] = month.id.split('-').map(Number)
  // 文件名已经是北京时间的自然日，月历计算不再依赖阅读者的时区。
  const start = (new Date(Date.UTC(year, number - 1, 1)).getUTCDay() + 6) % 7
  const length = new Date(Date.UTC(year, number, 0)).getUTCDate()
  return <section key={month.id} className="month" id={`month-${month.id}`}>
    <h3>{number} 月<small>{month.count} 条</small></h3>
    <div className="dates">
      {weekdays.map(day => <b key={day} aria-hidden="true">{day}</b>)}
      {Array.from({ length: start }, (_, i) => <span key={`pad-${i}`} />)}
      {Array.from({ length }, (_, i) => {
        const day = i + 1
        const date = `${month.id}-${String(day).padStart(2, '0')}`
        const count = month.dates.get(date)
        if (!count) return <span key={date}>{day}</span>
        return <a key={date} id={`day-${date}`} href={`./${date}.html`}
          aria-label={`${year}年${number}月${day}日，${count}条微博`}>{day}<small>{count}条</small></a>
      })}
    </div>
  </section>
}

function renderYear(year: Year) {
  const months = [...year.months.values()]
  return <div key={year.id} className="year">
    <a className="year-link" id={`choose-${year.id}`} href={`#year-${year.id}`}>{year.id}</a>
    <section className="annual" id={`year-${year.id}`} aria-label={year.id + '年'}>
      <nav aria-label={year.id + '年月份'}>
        <h2>{year.id} 年<small>{year.count} 条</small></h2>
        <a className="choose" href={`#choose-${year.id}`}>选择年份 ↑</a>
        <div className="months">
          {months.map(month => <a key={month.id} href={`#month-${month.id}`}>{Number(month.id.slice(-2))} 月</a>)}
        </div>
      </nav>
      <div className="calendars">
        {months.map(renderMonth)}
      </div>
    </section>
  </div>
}

export default function renderCatalog(bookname: string, days: TypeWeiboListByDay[]): string {
  const records = days.filter(day => day.weiboList.length).sort((a, b) => a.title.localeCompare(b.title))
  const years = new Map<string, Year>()
  let total = 0
  for (const { title, weiboList } of records) {
    const y = title.slice(0, 4)
    const m = title.slice(0, 7)
    const year: Year = years.get(y) ?? { id: y, count: 0, months: new Map() }
    const month: Month = year.months.get(m) ?? { id: m, count: 0, dates: new Map() }
    month.dates.set(title, weiboList.length)
    total += weiboList.length
    year.count += weiboList.length
    month.count += weiboList.length
    year.months.set(m, month)
    years.set(y, year)
  }
  const first = records[0]?.title
  const last = records.at(-1)?.title
  const sections = [...years.values()]
  const monthCount = sections.reduce((sum, year) => sum + year.months.size, 0)
  const user = records[0]?.weiboList[0]?.user
  const uid = user?.idstr || user?.id
  const title = bookname.replace(/-?\(\d{4}-\d{2}-\d{2}~\d{4}-\d{2}-\d{2}\)$/, '').replace(/-微博整理-?/, ' · 微博整理 ')
  return '<!doctype html>' + renderToStaticMarkup(<html lang="zh-CN">
    <head>
      <meta charSet="utf-8" />
      <meta httpEquiv="Content-Security-Policy" content={policy} />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{bookname}</title>
      <link rel="stylesheet" href="../css/catalog.css" />
    </head>
    <body>
      <main className={monthCount <= 1 ? 'single' : monthCount === 2 ? 'compact' : undefined}>
        <header>
          <div className="brand">
            <svg aria-hidden="true" viewBox="0 0 28 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
              <path d="M14 6Q9 2 2 3V19Q9 18 14 22Q19 18 26 19V3Q19 2 14 6V22" />
              <path d="M19 3V12L21 10L23 12V2Z" stroke="none" fill="#d79054" />
            </svg>
            稳部落 · 微博目录
          </div>
          <h1>{title}</h1>
          {first && <p>{uid && <span>UID {uid}</span>}<span>{first}{last !== first && ` 至 ${last}`}</span></p>}
          <div className="summary">
            <span><strong>{total.toLocaleString('zh-CN')}</strong> 条微博</span>
            <span><strong>{records.length.toLocaleString('zh-CN')}</strong> 天有微博</span>
          </div>
        </header>
        {first ? <>
          <p className="guide">选择年份和月份，点击绿色日期阅读当天的微博。</p>
          <div className="years">
            {sections.map(renderYear)}
          </div>
        </> : <p className="guide">本卷暂无微博。</p>}
      </main>
    </body>
  </html>)
}
