import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import createKnex, { type Knex } from 'knex'

const defaultSchemaPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../command/init.sql',
)

/**
 * Ensure the additive fetch-task schema exists before a GUI command creates a
 * batch. The normal application bootstrap runs the same SQL, but the explicit
 * boundary also keeps CLI and injected integration runs self-contained.
 */
export async function ensureFetchDatabaseSchema(
  database: Knex,
  schemaPath = defaultSchemaPath,
): Promise<void> {
  await database.raw('PRAGMA busy_timeout = 60000')
  const sqlContent = await fs.readFile(schemaPath, 'utf8')
  const taskTable = await database('sqlite_master')
    .select('sql')
    .where({ type: 'table', name: 'fetch_task' })
    .first() as { sql?: string } | undefined
  if (taskTable?.sql !== undefined && (
    taskTable.sql.includes("'profile'") === false || taskTable.sql.includes('entity_key') === false
  )) {
    await database.raw('PRAGMA foreign_keys = OFF')
    await database.raw('ALTER TABLE fetch_task RENAME TO fetch_task_pre_task4')
    await executeSchema(database, sqlContent)
    await database.raw(`
      INSERT INTO fetch_task (
        id, batch_id, target_id, parent_task_id, task_type, entity_key, range_start_at, range_end_at,
        page_no, sequence, status, attempt_count, total_count, cache_hits,
        claimed_by_run_id, last_error_json, created_at, updated_at, started_at, finished_at
      ) SELECT
        id, batch_id, target_id, parent_task_id, task_type, '', range_start_at, range_end_at,
        page_no, sequence, status, attempt_count, total_count, cache_hits,
        claimed_by_run_id, last_error_json, created_at, updated_at, started_at, finished_at
      FROM fetch_task_pre_task4
    `)
    await database.raw('DROP TABLE fetch_task_pre_task4')
    await executeSchema(database, sqlContent)
  } else {
    await executeSchema(database, sqlContent)
  }
  const taskColumns = await database.raw('PRAGMA table_info(fetch_task)') as Array<{ name: string }>
  if (taskColumns.some(({ name }) => name === 'result_json') === false) {
    await database.raw('ALTER TABLE fetch_task ADD COLUMN result_json text')
  }
  await database.raw('PRAGMA foreign_keys = ON')
}

async function executeSchema(database: Knex, sqlContent: string): Promise<void> {
  for (const statement of sqlContent.split(';')) {
    const normalized = statement.trim()
    if (normalized !== '') {
      await database.raw(normalized)
    }
  }
}

export { defaultSchemaPath as FETCH_DATABASE_SCHEMA_PATH }

/** Create an explicitly-scoped client for dashboard/manager work outside legacy globals. */
export function createFetchDatabaseClient(databasePath: string): Knex {
  return createKnex({
    client: 'better-sqlite3',
    connection: { filename: path.resolve(databasePath) },
    useNullAsDefault: true,
    pool: {
      min: 0,
      max: 1,
    },
    acquireConnectionTimeout: 60_000,
  })
}
