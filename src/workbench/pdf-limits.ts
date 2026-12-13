// 每卷按十进制 MB 限制，按年分卷尽量保留完整年份。
export const pdfSizeMb = { min: 100, max: 5000, single: 500, year: 5000 } as const
