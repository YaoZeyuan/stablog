import Base from './base'
import TypeWeibo from '../type/namespace/weibo'
import _ from 'lodash'
import DATE_FORMAT from '../constant/date_format'
import Mblog from './mblog'

type TypeMblogUserRecord = {
  account_uid: string
  raw_json: string
}

export default class MblogUser extends Base {
  static TABLE_NAME = `total_user`
  static TABLE_COLUMN = [`account_uid`, `raw_json`]

  /**
   * 获取数据库中的用户列表
   */
  static async asyncGetUserList(): Promise<TypeWeibo.TypeWeiboUserInfo[]> {
    let rawRecordList = <Array<TypeMblogUserRecord>>await this.db
      .select(this.TABLE_COLUMN)
      .from(this.TABLE_NAME)
      .catch(() => {
        return []
      })
    let recordList = []
    for (let rawItem of rawRecordList) {
      let record = JSON.parse(rawItem.raw_json)
      record.mblog_save_count = await Mblog.asyncGetMblogSaveCount(rawItem.account_uid)
      recordList.push(record)
    }
    return recordList
  }
  /**
   * 获取备份目标博主的资料
   */
  static async asyncGetUserInfo(accountUid: string, db = this.rawClient): Promise<TypeWeibo.TypeWeiboUserInfo | undefined> {
    const record = await db<TypeMblogUserRecord>(this.TABLE_NAME)
      .where('account_uid', '=', accountUid)
      .first('raw_json')
    return record ? JSON.parse(record.raw_json) : undefined
  }
}
