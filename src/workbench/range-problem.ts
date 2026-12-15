import type { Knex } from 'knex'

// 导出结束和清理多账号任务时，任务卡都显示最近一个异常时段。没读完的页优先显示请求失败原因。
export async function rangeProblem(db: Knex, jobId: string) {
  const problem = await db('backup_range as r').where({ job_id: jobId, state: 'mismatch' })
    .leftJoin('backup_range_check as c', 'c.range_id', 'r.id')
    .select('r.*', 'c.failure', db.raw('COUNT(*) OVER () AS problem_count')).orderBy('end_date', 'desc').first()
  if (!problem) return { problem: undefined, error: '' }
  const issue = problem.failure || problem.issue
  return { problem: { ...problem, issue }, error: `${problem.start_date} 至 ${problem.end_date}，${issue}。` }
}
