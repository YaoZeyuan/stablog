import type { Knex } from 'knex'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'

// 与新计划、博主资料和 pending → fetch 一起提交，恢复任务时不会再次清理。
export async function resetAccount(trx: Knex, key: { job_id: string; account_uid: string }) {
  const { job_id: jobId, account_uid: uid } = key
  if (!trx.isTransaction || !await trx('backup_target').where(key).where('stage', 'pending').first('job_id')) {
    throw new Error('只能在初始化抓取计划的事务中清理旧档案')
  }

  // 多账号任务的 backup_job.account_uid 为空。登录账号也可能恰好是要重抓的博主。
  const targets = trx('backup_target').where('account_uid', uid).whereNot('job_id', jobId)
  const previous = await trx('backup_job').whereIn('id', targets.clone().select('job_id')).select('id', 'status', 'config')
  // 下载登记只关联任务。磁盘中的成品、图片缓存和日志均不改动。
  await trx('backup_artifact').where('account_uid', uid).whereNot('job_id', jobId).delete()
  // 先级联删除时段、检查记录、重试、每日统计和详情进度，释放 backup_seen 对微博的引用。
  await targets.delete()
  for (const job of previous) {
    const row = trx('backup_job').where('id', job.id)
    const remaining: string[] = await trx('backup_target').where('job_id', job.id).pluck('account_uid')
    if (!remaining.length) {
      await row.delete()
      continue
    }

    // 旧任务继续导出时按 configList 取档案。汇总进度无法分摊到剩下的账号。
    const config: BackupTaskConfig = JSON.parse(job.config)
    config.configList = config.configList.filter(target => remaining.includes(target.uid))
    const changes = {
      account_uid: remaining.length === 1 ? remaining[0] : null,
      config: JSON.stringify(config), export_progress: null,
    }
    if (job.status === 'needs_rescan') {
      const issue = await trx('backup_range').where({ job_id: job.id, state: 'mismatch' }).orderBy('end_date', 'desc').first()
      await row.update({
        ...changes, status: issue ? 'needs_rescan' : 'complete',
        error: issue ? `${issue.start_date} 至 ${issue.end_date}，${issue.issue}。可重扫待核对时段。` : '',
      })
    } else {
      await row.update(changes)
    }
  }

  // 同步级联删除待补正文和本地搜索索引，包括导入后从未运行过任务的记录。
  await trx('total_mblog').where('account_uid', uid).delete()
  await trx('total_user').where('account_uid', uid).delete()
}
