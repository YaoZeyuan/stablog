import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import DataTransferExport from '../../src/command/datatransfer/export.js'
import DatabaseConfig from '../../src/config/database.js'
import Knex from '../../src/library/knex.js'
import { createFetchDatabaseClient, ensureFetchDatabaseSchema } from '../../src/application/fetch/fetch_database_schema.js'
import { createTestSandbox, type TestSandbox } from '../helpers/sandbox.js'

describe('数据全量导出预检', () => {
  let sandbox: TestSandbox
  let originalDatabaseUri: string

  beforeEach(async () => {
    sandbox = createTestSandbox('data-transfer')
    originalDatabaseUri = DatabaseConfig.uri
    DatabaseConfig.setUri(sandbox.databasePath)
    const database = createFetchDatabaseClient(sandbox.databasePath)
    await ensureFetchDatabaseSchema(database)
    await database.destroy()
  })

  afterEach(async () => {
    await Knex.destroy()
    DatabaseConfig.setUri(originalDatabaseUri)
    sandbox.cleanup()
  })

  it('通过可调用数据库代理读取用户及完整微博范围', async () => {
    await Knex('total_user').insert({
      author_uid: '1401527553',
      raw_json: JSON.stringify({ screen_name: 'tombkeeper' }),
    })
    await Knex('total_mblog').insert([
      { id: '1', author_uid: '1401527553', post_publish_at: 100, raw_json: '{}', is_retweet: 0, is_article: 0 },
      { id: '2', author_uid: '1401527553', post_publish_at: 200, raw_json: '{}', is_retweet: 0, is_article: 0 },
    ])

    await expect(DataTransferExport.preview('1401527553')).resolves.toMatchObject({
      uid: '1401527553',
      screenName: 'tombkeeper',
      firstMblogAt: 100,
      lastMblogAt: 200,
      totalCount: 2,
    })
  })
})
