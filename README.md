# 稳部落

稳部落是 DeepSeek Harness（DSH）插件，用于备份微博、浏览本地归档和生成离线 HTML 电子书。

## 安装

Beta 发布后，在 DSH 的「插件 → 添加插件」中输入 `stablog@beta`。首版也可以用 `npm pack` 生成 `stablog-4.0.0-beta.1.tgz`，再用绝对路径安装。

| 系统 | 本机环境 | 默认数据目录 |
| --- | --- | --- |
| Windows | DSH Desktop 或本机 DSH Web，已安装 Edge 或 Chrome | `%LOCALAPPDATA%\stablog` |
| macOS | DSH Desktop 或本机 DSH Web，已安装 Chrome 或 Edge，登录钥匙串可用 | `~/Library/Application Support/stablog` |
| Linux | 本机 DSH Web，具有图形桌面会话、Chrome、Edge 或 Chromium，以及 `secret-tool` 和可用的 Secret Service 密钥环。Ubuntu / Debian 的工具包名为 `libsecret-tools` | `$XDG_DATA_HOME/stablog`，默认 `~/.local/share/stablog` |

使用 DSH 命令行时，可将 npm 上的 Beta 版本添加到 Web profile。

```sh
dsh plugin --profile web add stablog@beta
dsh --profile web
```

打开一个 DSH 会话，再点左下角独占一行的「稳部落」进入工作台。后台子进程使用 DSH 宿主的 Node 运行时。

## 使用

1. 点击「登录微博」，在稳部落打开的独立浏览器窗口完成官方微博登录。后台确认并保存 Cookie 后会关闭窗口。
2. 填写要备份的微博 UID 或含 UID 的主页地址，选择页码和输出范围，然后开始备份。任务页显示当前进度、暂停和续跑操作。
3. 任务完成后保存 HTML ZIP，解压并打开其中的 `html/index.html` 离线阅读。

插件启动时会用保存的 Cookie 校验账号。Cookie 失效时，任务等原账号重新登录后继续。分页抓取时，每页数据与下一页的位置同时提交到 SQLite，退出后可从上次提交处恢复。

`stablog.sqlite` 保存归档、任务和进度。Windows 使用 DPAPI 保护 Cookie。macOS 和 Linux 将加密后的 Cookie 写入数据目录，密钥分别由 macOS 钥匙串和 Linux Secret Service 保存。也可在 DSH 配置补丁中设置 `stablog-host` 的 `config.dataDir` 为绝对路径。

## 开发与打包

```powershell
pnpm install --frozen-lockfile
pnpm test
npm pack
```

仓库根目录就是插件包。开发和验收使用 Node 26。TypeScript 通过 `tsc` 编译，`npm pack` 会构建宿主、工作台和 HTML 模板，并将结果与 Cordis 注册清单打包。DSH 安装时解析 npm 依赖，`better-sqlite3` 的 Windows、macOS 和 Linux 预编译绑定随包分发。

## 发布 Beta

先提交要发布的代码并确认 Git 工作区干净，然后用有发布权限的账号登录 npm 官方 registry。

```sh
npm login --registry=https://registry.npmjs.org/
pnpm run publish-beta --dry-run
pnpm run publish-beta
```

`--dry-run` 只预览版本和目标标签。正式执行时，命令会读取 npm 上的版本，首发使用 `4.0.0-beta.1`。当前版本尚未发布时继续使用该版本，已经发布时根据 `4.0.0` 下已发布的 Beta 编号递增。测试和打包成功后，命令在版本变化时创建本地 Git 提交，并发布到官方 registry 的 `beta` 标签。正式版待验收完成后另行发布。

[迁移方案](plan/任务1-迁移为dsh插件/迁移可行性分析.md)
