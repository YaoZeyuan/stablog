import fs from 'fs-extra'
import { z } from 'zod'
import Base from '~/src/command/base.js'
import CommonConfig from '~/src/config/common.js'
import Knex from '~/src/library/knex.js'
import type { DataTransferImportResult } from '~/src/shared/ipc/contract.js'

const MblogSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String),
  created_timestamp_at: z.number().finite(),
  user: z.object({ id: z.union([z.string(), z.number()]).transform(String) }).passthrough(),
  retweeted_status: z.unknown().optional(),
  article: z.unknown().optional(),
}).passthrough()

const ExportSchema = z.object({
  formatVersion: z.literal(CommonConfig.exportFormatVersion),
  users: z.array(z.object({
    uid: z.string().regex(/^\d{1,32}$/),
    info: z.record(z.string(), z.unknown()),
    records: z.array(MblogSchema),
  })).min(1),
}).passthrough()

export default class DataTransferImport extends Base {
  static readonly exportFormatVersion = CommonConfig.exportFormatVersion

  async execute(args: { importUri: string }): Promise<DataTransferImportResult> {
    const content = ExportSchema.parse(await fs.readJson(args.importUri))
    const result: DataTransferImportResult = { importedUserCount: 0, insertedMblogCount: 0, skippedMblogCount: 0 }
    await Knex.transaction(async (transaction) => {
      for (const user of content.users) {
        await transaction('total_user').insert({ author_uid: user.uid, raw_json: JSON.stringify(user.info) })
          .onConflict('author_uid').merge()
        result.importedUserCount += 1
        for (const record of user.records) {
          const before = await transaction('total_mblog').where('id', record.id).first()
          if (before !== undefined) {
            result.skippedMblogCount += 1
            continue
          }
          await transaction('total_mblog').insert({
            id: record.id,
            author_uid: user.uid,
            is_retweet: record.retweeted_status === undefined ? 0 : 1,
            is_article: record.article === undefined ? 0 : 1,
            raw_json: JSON.stringify(record),
            post_publish_at: record.created_timestamp_at,
          })
          result.insertedMblogCount += 1
        }
      }
    })
    this.log('增量导入完成', result)
    return result
  }
}
