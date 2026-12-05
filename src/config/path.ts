import path from 'path'
class Path {
  // 根路径
  static readonly rootPath = path.resolve(__dirname, '../../')
  static readonly dataPath = path.resolve(process.env.STABLOG_DSH_DATA_DIR || Path.rootPath)
  // 项目打包时只打包dist目录, 因此路径中不能带src
  static readonly resourcePath = path.resolve(path.resolve(__dirname, '../'), 'public')
  static readonly cachePath = path.resolve(Path.dataPath, '缓存文件')
  static readonly imgCachePath = path.resolve(Path.cachePath, 'imgPool')
  static readonly htmlCachePath = path.resolve(Path.cachePath, 'html')
  static readonly outputPath = path.resolve(Path.dataPath, '稳部落输出的电子书')
  static readonly htmlOutputPath = path.resolve(Path.outputPath)

  // package.json文件
  static readonly packageJsonUri = path.resolve(Path.rootPath, 'package.json')

  // 本地配置文件, 随时更新
  static readonly configUri = path.resolve(Path.dataPath, 'config.json')
  static readonly customerTaskConfigUri = path.resolve(Path.dataPath, 'customer_task_config.json')
  static readonly readListUri = path.resolve(Path.dataPath, 'read_list.txt')
  static readonly runtimeLogUri = path.resolve(Path.dataPath, 'runtime.log')

  static readonly allPathList = [
    Path.dataPath,
    Path.cachePath,
    Path.imgCachePath,
    Path.htmlCachePath,
    Path.outputPath,
    Path.htmlOutputPath,
  ]
}

export default Path
