import _ from 'lodash'
class StringUtil {
    static readonly pdfReadingHint = '_推荐使用多看阅读打开'

    static volumeTitle(name: string, uid: string, number: number, total: number | undefined, posts: number, first: string, last: string, format: 'pdf' | 'html' | 'md') {
        const pad = (value: number) => String(value).padStart(3, '0')
        const count = total === undefined ? '' : `(共${pad(total)}卷)`
        const label = format === 'html' ? 'HTML-' : format === 'md' ? '纯文本-' : ''
        const suffix = `(${uid})-微博整理-${label}第${pad(number)}卷${count}-${posts}条-(${first}~${last})`
        return this.authorFilename(name, format === 'pdf' ? suffix + this.pdfReadingHint : suffix, 4)
    }

    // 文件系统限制 UTF-8 字节数，DSH 限制字符数。只截短昵称，保留完整的档案信息。
    static authorFilename(name: string, suffix: string, reserved = 0) {
        let author = ''
        for (const char of this.encodeFilename(name).replace(/[\x00-\x1f\ud800-\udfff]/gu, '')) {
            if (Buffer.byteLength(author + char + suffix) + reserved > 255 || author.length + char.length + suffix.length + reserved > 200) break
            author += char
        }
        return author + suffix
    }

    /**
     * 
     * @param rawFilename 
     */
    static encodeFilename(rawFilename: string) {
        let encodeFilename = rawFilename
        let illegalCharMap = {
            '\\': '＼',
            '/': '／',
            ':': '：',
            '*': '＊',
            '?': '？',
            '=': '＝',
            '%': '％',
            '+': '＋',
            '<': '《',
            '>': '》',
            '|': '｜',
            '"': '〃',
            '!': '！',
            '\n': '',
            '\r': '',
            '&': '＆',
        }
        for (let key of Object.keys(illegalCharMap)) {
            let legalChar: string = _.get(illegalCharMap, [key], '')
            // 全局替换
            encodeFilename = encodeFilename.replace(new RegExp(`\\${key}`, 'g'), legalChar)
        }
        return encodeFilename
    }
}
export default StringUtil
