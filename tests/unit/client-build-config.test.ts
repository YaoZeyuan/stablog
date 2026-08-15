import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { UserConfig } from 'vite'
import { describe, expect, it } from 'vitest'
import viteConfig from '../../client/vite.config.mts'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

describe('客户端构建配置', () => {
  it('生产环境使用相对基础路径且开发环境使用固定桌面端地址', () => {
    const config = viteConfig as UserConfig

    expect(config.root).toBe(path.resolve(repositoryRoot, 'client'))
    expect(config.base).toBe('./')
    expect(config.server).toMatchObject({
      host: '127.0.0.1',
      port: 8000,
      strictPort: true,
      fs: {
        strict: true,
        allow: [repositoryRoot],
      },
    })
  })

  it('渲染进程不依赖旧前端框架与运行时全局变量填充', () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.resolve(repositoryRoot, 'client/package.json'), 'utf8'),
    ) as {
      scripts: Record<string, string>
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    const allDependencies = {
      ...packageJson.dependencies,
      ...packageJson.devDependencies,
    }

    expect(packageJson.scripts.start).toBe('vite')
    expect(packageJson.scripts.build).toBe('vite build')
    expect(Object.keys(allDependencies).some((name) => name.startsWith('@umijs/'))).toBe(false)
    expect(fs.existsSync(path.resolve(repositoryRoot, 'client/.umirc.ts'))).toBe(false)
  })

  it('桌面构建显式复制数据库结构文件且运行时动态导入不使用路径别名', () => {
    const buildScript = fs.readFileSync(path.resolve(repositoryRoot, 'script/build.cjs'), 'utf8')
    const legacyAdapters = fs.readFileSync(
      path.resolve(repositoryRoot, 'src/application/legacy/legacy_workflow_adapters.ts'),
      'utf8',
    )

    expect(buildScript).toContain("'src', 'command', 'init.sql'")
    expect(buildScript).toContain('fs.copyFileSync(schemaSourcePath, schemaTargetPath)')
    expect(legacyAdapters).not.toMatch(/import\(['\"]~\//)
    expect(legacyAdapters).toContain("import('../../command/init_env.js')")
  })

  it('后端业务代码只能通过公共 HTTP 层使用 Axios', () => {
    const sourceRoot = path.resolve(repositoryRoot, 'src')
    const directAxiosUsers = collectTypeScriptFiles(sourceRoot)
      .filter((filePath) => fs.readFileSync(filePath, 'utf8').match(/from\s+['\"]axios['\"]|require\(['\"]axios['\"]\)/))
      .map((filePath) => path.relative(repositoryRoot, filePath).replaceAll('\\', '/'))

    expect(directAxiosUsers).toEqual(['src/library/http/index.ts'])
  })
})

function collectTypeScriptFiles(directoryPath: string): string[] {
  return fs.readdirSync(directoryPath, { withFileTypes: true }).flatMap((entry) => {
    const targetPath = path.resolve(directoryPath, entry.name)
    if (entry.isDirectory()) return collectTypeScriptFiles(targetPath)
    return /\.(?:ts|tsx)$/.test(entry.name) ? [targetPath] : []
  })
}
