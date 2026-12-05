import knex from 'knex'
import Database from '../config/database'

const SqliteDialect = require('knex/lib/dialects/better-sqlite3')
const sqliteDriver = require('better-sqlite3')

// The native driver is bundled inside stablog, independently of where DSH installs Knex.
class BundledSqliteDialect extends SqliteDialect {
  _driver() {
    return sqliteDriver
  }
}

export function createDatabase(filename: string) {
  return knex({
    client: BundledSqliteDialect as unknown as typeof knex.Client,
    connection: { filename },
    useNullAsDefault: true,
    pool: {
      max: 1,
      // Release unused file handles without destroying the only in-memory database.
      min: filename === ':memory:' ? 1 : 0,
      idleTimeoutMillis: 100,
      reapIntervalMillis: 150,
    },
    acquireConnectionTimeout: 60_000,
  })
}

export default createDatabase(Database.uri)
