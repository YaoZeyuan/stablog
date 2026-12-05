# 稳部落

稳部落是 DeepSeek Harness（DSH）插件，用于备份微博、浏览本地归档和生成离线 HTML 电子书。

## 安装

在 DSH 的「插件 → 添加插件」中输入发布后的 npm 包名 `stablog`。本地验证可以添加 `npm pack` 生成的 `stablog-4.1.0.tgz` 绝对路径。

| 系统 | 本机环境 | 默认数据目录 |
| --- | --- | --- |
| Windows | DSH Desktop 或本机 DSH Web，已安装 Edge 或 Chrome | `%LOCALAPPDATA%\stablog` |
| macOS | DSH Desktop 或本机 DSH Web，已安装 Chrome 或 Edge，登录钥匙串可用 | `~/Library/Application Support/stablog` |
| Linux | 本机 DSH Web，具有图形桌面会话、Chrome、Edge 或 Chromium，以及 `secret-tool` 和可用的 Secret Service 密钥环。Ubuntu / Debian 的工具包名为 `libsecret-tools` | `$XDG_DATA_HOME/stablog`，默认 `~/.local/share/stablog` |

使用 DSH 命令行时，可将本地包添加到 Web profile。

```sh
dsh plugin --profile web add ./stablog-4.1.0.tgz
dsh --profile web
```

打开一个 DSH 会话，再从侧栏进入「稳部落」。后台子进程使用 DSH 宿主的 Node 运行时。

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

仓库根目录就是插件包。开发和验收使用 Node 26。TypeScript 通过 `tsc` 编译，`npm pack` 会构建宿主、工作台和 HTML 模板，并将结果与 Cordis 注册清单打包。DSH 安装时解析 npm 依赖，`better-sqlite3` 的 Windows、macOS 和 Linux 预编译绑定随包分发。拥有 npm 包发布权限的维护者可用 `npm publish` 发布相同的包。

[迁移方案](plan/任务1-迁移为dsh插件/迁移可行性分析.md)
