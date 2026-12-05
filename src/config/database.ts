import path from 'path'
import Path from './path'
class Database {
  static readonly uri: string = path.resolve(Path.dataPath, 'stablog.sqlite')
}
export default Database
