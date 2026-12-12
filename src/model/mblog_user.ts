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
  static async asyncGetUserInfo(accountUid: string): Promise<TypeWeibo.TypeWeiboUserInfo> {
    let recordList = <Array<TypeMblogUserRecord>>await this.db
      .select(this.TABLE_COLUMN)
      .from(this.TABLE_NAME)
      .where('account_uid', '=', accountUid)
      .catch(() => {
        return []
      })
    if (recordList.length === 0) {
      // @ts-ignore
      return {}
    }
    // 只可能取到一条记录
    let record = recordList[0]

    let userInfo = JSON.parse(record.raw_json)
    return userInfo
  }
}
