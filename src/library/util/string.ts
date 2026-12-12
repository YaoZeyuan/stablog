import _ from 'lodash'
class StringUtil {
    static volumeTitle(name: string, uid: string, number: number, total: number | undefined, posts: number, first: string, last: string, format: 'pdf' | 'html' | 'md') {
        const pad = (value: number) => String(value).padStart(3, '0')
        const count = total === undefined ? '' : `(共${pad(total)}卷)`
        const label = format === 'html' ? 'HTML-' : format === 'md' ? '纯文本-' : ''
        const suffix = `(${uid})-微博整理-${label}第${pad(number)}卷${count}-${posts}条-(${first}~${last})`
        // 为扩展名保留空间，过长的昵称也不能挤掉 UID、卷号或日期。
        let author = ''
        for (const char of this.encodeFilename(name).replace(/[\x00-\x1f]/g, '')) {
            if (Buffer.byteLength(author + char + suffix) > 251 || author.length + char.length + suffix.length > 196) break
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
