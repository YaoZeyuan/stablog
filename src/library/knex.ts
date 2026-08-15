import createKnex, { Knex as KnexType } from 'knex'
import Database from '~/src/config/database.js'
import Logger from '~/src/library/logger.js'
import { LogLevel, LogStage, LogStatus } from '~/src/shared/logging/log_contract.js'

let activeClient: KnexType | undefined
let activeDatabaseUri = ''

function createClient(databaseUri: string): KnexType {
  const client = createKnex({
    client: 'better-sqlite3',
    connection: {
      filename: databaseUri,
    },
    useNullAsDefault: true,
    pool: {
      max: 1,
      min: 0,
      idleTimeoutMillis: 100,
      reapIntervalMillis: 150,
    },
    acquireConnectionTimeout: 60000,
  })
  const startedAtByQuery = new Map<string, number>()
  client.on('query', (query) => {
    startedAtByQuery.set(query.__knexQueryUid, Date.now())
    Logger.event({
      eventCode: 'database.query.start',
      stage: LogStage.DATABASE,
      status: LogStatus.START,
      level: LogLevel.DEBUG,
      message: '数据库请求开始',
      details: { method: query.method, sql: query.sql },
    })
  })
  client.on('query-response', (response, query) => {
    const startedAt = startedAtByQuery.get(query.__knexQueryUid)
    startedAtByQuery.delete(query.__knexQueryUid)
    Logger.event({
      eventCode: 'database.query.success',
      stage: LogStage.DATABASE,
      status: LogStatus.SUCCESS,
      level: LogLevel.DEBUG,
      durationMs: startedAt === undefined ? undefined : Date.now() - startedAt,
      message: '数据库请求完成',
      details: { method: query.method, result: summarizeDatabaseResult(response) },
    })
  })
  client.on('query-error', (error, query) => {
    const startedAt = startedAtByQuery.get(query.__knexQueryUid)
    startedAtByQuery.delete(query.__knexQueryUid)
    Logger.event({
      eventCode: 'database.query.failure',
      stage: LogStage.DATABASE,
      status: LogStatus.FAILURE,
      level: LogLevel.ERROR,
      durationMs: startedAt === undefined ? undefined : Date.now() - startedAt,
      message: '数据库请求失败',
      error: Logger.serializeError(error),
      details: { method: query.method },
    })
  })
  return client
}

function summarizeDatabaseResult(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) return { type: 'array', count: value.length }
  if (value !== null && typeof value === 'object') return { type: 'object', keys: Object.keys(value).slice(0, 20) }
  return { type: typeof value }
}

function getClient(): KnexType {
  if (activeClient === undefined || activeDatabaseUri !== Database.uri) {
    if (activeClient !== undefined) {
      void activeClient.destroy()
    }
    activeDatabaseUri = Database.uri
    activeClient = createClient(activeDatabaseUri)
  }
  return activeClient
}

const callableTarget = (() => undefined) as unknown as KnexType
const Knex = new Proxy(callableTarget, {
  apply(_target, _thisArgument, argumentList) {
    return Reflect.apply(getClient() as unknown as (...args: unknown[]) => unknown, getClient(), argumentList)
  },
  get(_target, property) {
    if (property === 'destroy') {
      return async () => {
        if (activeClient !== undefined) {
          await activeClient.destroy()
          activeClient = undefined
          activeDatabaseUri = ''
        }
      }
    }
    const client = getClient() as unknown as Record<PropertyKey, unknown>
    const value = client[property]
    return typeof value === 'function' ? value.bind(client) : value
  },
})

export default Knex
