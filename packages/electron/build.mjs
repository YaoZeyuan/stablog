import { execSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative } from 'node:path'
import { Arch, build, Platform } from 'electron-builder'
import { desktopTarget, installerName } from './platform.cjs'

const desktop = import.meta.dirname
const root = join(desktop, '../..')
const manifest = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
const project = manifest(root)
const app = manifest(desktop)
const entries = [app.main, 'preload.cjs', 'updater.cjs', 'platform.cjs']
const dirOnly = process.argv.includes('--dir')
const target = desktopTarget()
const { platform, arch, id } = target
const artifactName = installerName(target, project.version)
const mac = platform === 'darwin'
const nativeTarget = `${platform}-${arch}`
const builder = mac ? Platform.MAC : Platform.WINDOWS
const publisherName = process.env.STABLOG_PUBLISHER_NAME?.trim()
const signing = !mac && Boolean(process.env.WIN_CSC_LINK || process.env.CSC_LINK)
const executableDir = dirname(createRequire(import.meta.url)('electron'))

if (signing && !publisherName) throw new Error('签名构建需要指定 STABLOG_PUBLISHER_NAME')

// 部分包禁止通过 exports 读取 package.json。按 Node 的查找顺序定位目录，
// 再解开 pnpm 的 junction，避免安装包依赖构建机上的 node_modules。
function candidates(dir, name) {
  const loader = createRequire(join(dir, 'package.json'))
  return loader.resolve.paths(name + '/package.json').map(path => join(path, name))
}

function copyProductionModules(appDir) {
  const installed = new Map()
  // 先放工作台的直接依赖。相同版本尽量复用，版本冲突时放在依赖方自己的 node_modules。
  const queue = [{ source: root, target: appDir }]
  for (const { source, target } of queue) {
    const pkg = manifest(source)
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
      if (pkg.peerDependenciesMeta?.[name]?.optional && !pkg.dependencies?.[name]) continue
      if (name.startsWith('@img/sharp-') && !name.endsWith('-' + nativeTarget)) continue
      const path = candidates(source, name).find(dir => existsSync(join(dir, 'package.json')))
      if (!path) {
        if (pkg.optionalDependencies?.[name]) continue
        throw new Error(`缺少 ${pkg.name} 的运行依赖 ${name}`)
      }
      const from = realpathSync(path)
      const found = candidates(target, name).find(dir => installed.has(dir))
      if (found && installed.get(found) === from) continue
      const to = join(found ? target : appDir, 'node_modules', name)
      if (installed.has(to)) throw new Error(`运行依赖版本冲突，无法打包 ${name}`)
      cpSync(from, to, {
        recursive: true,
        dereference: true,
        filter(file) {
          if (basename(file) === 'node_modules') return false
          if (name !== 'better-sqlite3') return true
          const subpath = relative(from, file)
          // 只带当前平台的预编译库，不带其他平台的二进制及本机编译目录。
          return !['build', 'src', 'deps'].includes(subpath)
            && (dirname(subpath) !== 'prebuilds' || basename(file) === nativeTarget + '.node')
        },
      })
      installed.set(to, from)
      queue.push({ source: from, target: to })
    }
  }
  const modules = join(appDir, 'node_modules')
  if (!existsSync(join(modules, 'better-sqlite3/prebuilds', nativeTarget + '.node'))) throw new Error(`缺少 ${id} 版 SQLite`)
  const sharpLib = join(modules, `@img/sharp-${nativeTarget}/lib`)
  const vips = join(modules, `@img/sharp-libvips-${nativeTarget}/lib`)
  if (!existsSync(sharpLib) || !readdirSync(sharpLib).some(file => file.endsWith('.node')) ||
      (mac && (!existsSync(vips) || !readdirSync(vips).some(file => file.endsWith('.dylib'))))) {
    throw new Error(`缺少 ${id} 版 sharp 或 libvips，请确认 pnpm install 包含可选依赖`)
  }
}

execSync('npm run build', { cwd: root, stdio: 'inherit', windowsHide: true })
await build({
  projectDir: desktop,
  targets: builder.createTarget(dirOnly ? 'dir' : mac ? 'dmg' : 'nsis', Arch[arch]),
  publish: 'never',
  config: {
    // 沿用 3.x 的安装身份，由 NSIS 执行常规升级和旧版卸载。
    appId: 'stablog',
    artifactName,
    productName: app.productName,
    // 与官网共用矢量图。builder 生成 ICO 和 ICNS，NSIS 安装、卸载程序和 DMG 沿用应用图标。
    icon: join(root, 'website/public/favicon.svg'),
    directories: { output: join(desktop, 'release') },
    electronVersion: app.devDependencies.electron,
    // macOS 可执行文件在 dist/Electron.app/Contents/MacOS 下，builder 会自行追加 Electron.app。
    electronDist: mac ? join(executableDir, '../../..') : executableDir,
    asar: false,
    files: [...entries],
    // Electron 和内部工作台都从打包后的 package.json 读取项目版本。
    extraMetadata: { version: project.version, dependencies: project.dependencies },
    // 由 afterPack 复制工作台运行依赖，跳过自动安装、收集和原生模块重编译。
    beforeBuild: async () => false,
    afterPack({ appOutDir, packager }) {
      const appDir = join(packager.getResourcesDir(appOutDir), 'app')
      for (const file of entries) {
        if (!existsSync(join(appDir, file))) throw new Error(`缺少桌面入口文件 ${file}`)
      }
      cpSync(join(root, 'dist'), join(appDir, 'dist'), { recursive: true })
      copyProductionModules(appDir)
    },
    // 两个平台都由用户在浏览器下载安装包，关闭 builder 的更新源和增量文件。
    publish: null,
    forceCodeSigning: signing,
    mac: {
      category: 'public.app-category.utilities',
      identity: '-',
      hardenedRuntime: false,
      notarize: false,
    },
    dmg: { sign: false, writeUpdateInfo: false },
    win: {
      signExecutable: signing,
      signtoolOptions: { publisherName: signing ? publisherName : null },
    },
    nsis: {
      oneClick: false,
      allowToChangeInstallationDirectory: true,
      deleteAppDataOnUninstall: false,
      differentialPackage: false,
    },
  },
})
