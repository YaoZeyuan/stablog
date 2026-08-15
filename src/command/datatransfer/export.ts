import fs from 'fs-extra'
import dayjs from 'dayjs'
import Base from '~/src/command/base.js'
import CommonConfig from '~/src/config/common.js'
import Knex from '~/src/library/knex.js'
import StringUtil from '~/src/library/util/string.js'
import type { DataTransferExportPreview } from '~/src/shared/ipc/contract.js'

type UserRow = { author_uid: string; raw_json: string }
type MblogRow = { id: string; author_uid: string; post_publish_at: number; raw_json: string }

export type StableDataExport = {
  formatVersion: string
  exportedAt: string
  users: Array<{ uid: string; info: unknown; firstMblogAt?: number; lastMblogAt?: number; totalCount: number; records: unknown[] }>
}

export default class DataTransferExport extends Base {
  static readonly exportFormatVersion = CommonConfig.exportFormatVersion

  static async preview(uid: string): Promise<DataTransferExportPreview> {
    const userRow = await Knex<UserRow>('total_user').where('author_uid', uid).first()
    if (userRow === undefined) throw new Error(`未找到 UID ${uid} 的用户资料`)
    const userInfo = JSON.parse(userRow.raw_json) as Record<string, unknown>
    const recordRows = await Knex<MblogRow>('total_mblog').where('author_uid', uid)
      .select(['post_publish_at']).orderBy('post_publish_at', 'asc')
    const firstMblogAt = recordRows[0]?.post_publish_at
    const lastMblogAt = recordRows[recordRows.length - 1]?.post_publish_at
    const totalCount = recordRows.length
    const screenName = typeof userInfo.screen_name === 'string' && userInfo.screen_name !== '' ? userInfo.screen_name : uid
    const range = firstMblogAt === undefined || lastMblogAt === undefined
      ? '无记录'
      : `从${formatTime(firstMblogAt)}到${formatTime(lastMblogAt)}`
    const suggestedFileName = StringUtil.encodeFilename(
      `${screenName}-${uid}-${range}-共${totalCount}条-v${this.exportFormatVersion}-稳部落数据导出记录.json`,
    )
    return { uid, screenName, firstMblogAt, lastMblogAt, totalCount, formatVersion: this.exportFormatVersion, suggestedFileName }
  }

  async execute(args: { exportUri: string; uid: string }): Promise<DataTransferExportPreview> {
    const preview = await DataTransferExport.preview(args.uid)
    const userRow = await Knex<UserRow>('total_user').where('author_uid', args.uid).first()
    const recordRows = await Knex<MblogRow>('total_mblog').where('author_uid', args.uid)
      .orderBy([{ column: 'post_publish_at', order: 'asc' }, { column: 'id', order: 'asc' }])
    const payload: StableDataExport = {
      formatVersion: DataTransferExport.exportFormatVersion,
      exportedAt: new Date().toISOString(),
      users: [{
        uid: args.uid,
        info: JSON.parse(userRow!.raw_json) as unknown,
        firstMblogAt: preview.firstMblogAt,
        lastMblogAt: preview.lastMblogAt,
        totalCount: recordRows.length,
        records: recordRows.map((row) => JSON.parse(row.raw_json) as unknown),
      }],
    }
    await fs.outputJson(args.exportUri, payload, { spaces: 2 })
    this.log('全量导出完成', { uid: args.uid, totalCount: recordRows.length, exportUri: args.exportUri })
    return preview
  }
}

function formatTime(epochSeconds: number): string {
  return dayjs.unix(epochSeconds).format('YYYY-MM-DD_HH-mm-ss')
}
