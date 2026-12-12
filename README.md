# 稳部落

稳部落是 DeepSeek Harness（DSH）插件，用于备份微博、浏览本地档案和生成离线 HTML 电子书。也可以同时导出可搜索正文的 PDF。

[安装与登录](website/guide/install.md) · [备份微博](website/guide/backup.md) · [浏览档案与导出](website/guide/archive.md) · [常见问题](website/guide/faq.md)

## 安装

在 DSH 新建「标准」会话，复制下面整段提示词并发送。若会话未提供 `plugin_manager`，可以换到「创造」会话再试。

```text
请在我当前的 DeepSeek Harness 中安装稳部落（微博备份工作台）的 Beta 版。
用 DSH 自带的 plugin_manager 管理当前 profile。先用 list_bundles 检查 stablog-4-weibo。
如果还未安装，调用 install_bundle，target 为 stablog-4-weibo@beta，registry 为 https://registry.npmjs.org/。
如果已安装但未启用，用 set_bundle 为 stablog-4-weibo 设置 enabled=true。
如果 DSH 请求审批，请让我在 DSH 中确认。安装后检查实际版本和启用状态。
安装并启用后，告诉我从左下角点「稳部落」。工具提示需要重启时，请告诉我重启。
如果会话没有插件管理工具，请指引我在「插件 → 添加插件」中输入 stablog-4-weibo@beta。
```

也可以直接在 DSH 的「插件 → 添加插件」中输入 `stablog-4-weibo@beta`。要安装本地构建，在仓库根目录运行 `npm pack`，再在添加插件时输入生成的 `.tgz` 的绝对路径。 [DSH 插件管理工具](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/boot/plugin-manager/README.zh.md)

| 系统 | 本机环境 | 默认数据目录 |
| --- | --- | --- |
| Windows | DSH Desktop 或本机 DSH Web，已安装 Edge 或 Chrome | `%LOCALAPPDATA%\stablog` |
| macOS | DSH Desktop 或本机 DSH Web，已安装 Chrome 或 Edge，登录钥匙串可用 | `~/Library/Application Support/stablog` |
| Linux | 本机 DSH Web，具有图形桌面会话、Chrome、Edge 或 Chromium，以及 `secret-tool` 和可用的 Secret Service 密钥环。Ubuntu / Debian 的工具包名为 `libsecret-tools` | `$XDG_DATA_HOME/stablog`，默认 `~/.local/share/stablog` |

使用 DSH 命令行时，可将 npm 上的 Beta 版本添加到 Web profile。

```sh
dsh plugin --profile web add stablog-4-weibo@beta
dsh --profile web
```

打开一个 DSH 会话，再点左下角独占一行的「稳部落」进入工作台。后台子进程使用 DSH 宿主的 Node 运行时。

## 使用

1. 点击「登录微博」，在独立浏览器窗口完成微博登录。如果网页版提示再次登录，请使用同一账号。后台确认并保存 Cookie 后会关闭窗口。
2. 粘贴微博主页链接或填写 UID，每行一个。选择「抓取日期范围」，按北京时间计算，包含起止两天。
3. 默认只导出 HTML。展开「导出设置」可选择导出日期和分卷方式。需要 PDF 时，在「创建备份任务」按钮上方勾选「同时导出 PDF」。
4. 每卷的 ZIP 和 PDF 分开保存。完整解压 ZIP 后，打开 `html/index.html` 离线阅读。PDF 可直接打开并搜索中文正文，图片中的文字不会自动识别。

导出 PDF 需要本机安装 Edge 或 Chrome，Linux 也支持 Chromium。勾选时工作台会自动检测。若未检测到，可点「下载 Chrome」，安装后点「重新检测」，或点「仅导出 HTML」取消 PDF 选项。

同时最多运行一个抓取任务和一个导出任务。上一项开始导出后，下一项即可抓取。使用已有备份导出时，只需等待前面的导出任务。

任务卡显示整理页面、处理图片、打包 ZIP 和生成 PDF 的进度。图片去重后分别统计新下载、使用缓存和失败的数量。继续同一任务时，已完成且内容未变的 ZIP 和 PDF 分卷可以分别复用。

导出时最多同时下载 10 张图片，每完成一张就开始处理下一张。每次下载限时 10 秒。新浪图床遇到临时断连、超时等情况时，首次请求后最多再试 3 次。

支持桌面端的 `weibo.com/u/UID`、移动端的 `m.weibo.cn/u/UID` 和 `m.weibo.cn/profile/UID`。昵称链接 `weibo.com/n/昵称` 及个性域名 `weibo.com/个性域名` 需要登录微博后查询。

工作台首屏的「本机备份服务」开关控制稳部落后台。重启 DSH 或备份服务后，原先运行和排队的任务都会显示为「已暂停」。在想恢复的任务上点「继续」，即可从已保存的进度续跑。新建任务照常排队执行。

工作台顶部显示当前版本，并提供「检查更新」。发现新版时会显示可关闭的提示，关闭后不再自动提醒同一版本。更新由用户决定，不会自动安装。[检查与更新插件](website/guide/install.md#update)

插件启动时会用保存的 Cookie 校验账号。登录失效时，用原账号重新登录，再到对应任务上点「继续」。每页数据与所在日期段的进度一起写入 SQLite。

再次备份同一博主时，工作台会沿用同一登录账号已查完的历史时段。按北京时间，从上次查询往前一个月的当天起重新抓取，也会查询之前未完成的日期。要强制重查某段历史，点击「补查此段」，或在创建任务时勾选「逐日核对」。任务显示「待核对」时，可点击「重扫待核对时段」。

普通备份会把连续日期合并查询，每段最多 10 年。微博较少时直接翻页，较多时按需拆到年、半年、季度、月或更短时段。倒序列表首批已覆盖的月份无需再查，最后一条所在的月份仍会读完。

点「任务明细」查看抓取进度。展开时段可查看每段的读取情况、微博显示的条数和实际找到的条数。「年度日历」按月展示全年，绿色表示已完成，灰色表示待抓取，蓝色表示微博已保存、长文或文章待补全，红色表示抓取或核对失败。选中日期可查看条数和查询时间，点「填入抓取日期」可准备单日补查。

插件内置 2,992 张微博表情，支持 7,481 个名称和别名。预览和导出都能离线读取表情，无图导出时保留表情文字。

所有列表页都成功返回且只有数量差异时，任务显示「已完成」并列出差额。微博没有说明相差的记录是否仅自己可见。

长文和文章分别显示进度。微博确认请求成功但未提供可见长文时，工作台保留列表正文并将该项记为已处理。若详情请求失败，开始生成 HTML 后即可点击「重试失败详情」，只重试该任务还没补全的记录。补齐内容后请保存新任务生成的文件。

点击「检查登录」后，工作台会弹窗显示结果。登录有效时显示账号 UID。

「本地档案」默认按发布时间从旧到新展示，可以切换到从新到旧。Markdown 博文和转发原文按微博桌面版样式排版，有原文时可以切换查看并复制。导出的 HTML 也能离线查看排版和原文。

搜索当前账号的全部本地微博时，多个关键词用空格分隔。同一条微博必须包含所有关键词，正文、转发原文和文章可以分别命中。结果按当前时间顺序显示前 10 条，点击即可翻页并定位到原帖。

在「本地档案」中，选好账号后点「导出 JSON」，可按日期导出，也可留空导出该账号的全部微博。「导入 JSON」支持旧版稳部落的 `1.0.0` 格式，按微博 ID 去重，保留已有记录。迁移文件包含账号资料、微博和图片链接，不包含图片文件、登录凭据或任务进度。

「运行日志」默认每 3 秒刷新一次。关闭「自动刷新」可以停在当前内容上查看，点「刷新」可手动更新。后台记录日志和任务进度不受影响。

在「本地档案」里，点击「查看图片」、普通配图或文章插图即可在当前页看大图。支持放大、左右方向键切换同组图片，按 Esc 关闭。新浪图床图片由本机服务读取，首次加载需联网，预览与导出共用磁盘缓存。新导出的 HTML 也会保存「查看图片」链接中的原图。

点击「微博正文」、视频标题或带链接的视频封面，可在默认浏览器中查看原文或视频。视频只保存封面。可在页脚输入页码，按 Enter 或点击「跳转」。

`stablog.sqlite` 保存归档、任务和进度。用 SQLite 查看时，`account_uid` 是被备份的博主，`login_uid` 是登录账号。打开 `backup_range_overview` 视图可按昵称和 UID 查看日期、查询时间和结果。

Windows 使用 DPAPI 保护 Cookie。macOS 和 Linux 将加密后的 Cookie 写入数据目录，密钥分别由 macOS 钥匙串和 Linux Secret Service 保存。也可在 DSH 配置补丁中设置 `stablog-host` 的 `config.dataDir` 为绝对路径。

### 用 DSH 排查备份中断

在出错任务上点「排查问题」，选择「仅异常」并展开失败的请求。可以直接核对请求参数、微博显示的总数、本页返回条数和出错字段的实际值。点「查看返回原文」可检查微博当时返回的内容，无需重新抓取。

**反馈问题时，点「复制排障信息」即可。** 这会复制单次请求、异常和已保存的完整返回原文，无需开启开发者模式。内容未经脱敏，可能包含整页微博和本机路径，请检查后再分享。也可在任务的诊断目录中打开 `failures.jsonl`，每行记录一次失败。未收到响应时，`rawBody` 为 `null`。

需要 DSH 分析时，开启「开发者模式」并点「让 DSH 排障」，可以查看原因、最近保存的进度和建议的恢复步骤。也可以点「复制排障提示词」粘贴到 DSH 新会话。

日志按原文保存在本机，未经脱敏。普通模式记录请求、断点、异常堆栈和失败响应，开发者模式还会保存后续抓取成功的响应，可能包含微博正文。点击「让 DSH 排障」会将诊断信息交给 DSH 配置的默认模型。关闭开发者模式会停止额外记录，已保存的日志仍保留。

## 开发与打包

### 在浏览器中调试

```powershell
pnpm install --frozen-lockfile
pnpm dev
```

用浏览器打开终端打印的完整本机地址，保留 `#` 后的会话标识。每次启动会分配新地址。开发用的登录信息、SQLite 和日志放在仓库下的 `tmp/workbench-dev`，与日常 DSH 档案分开。修改 `src/workbench/web` 下的页面、样式或前端脚本后刷新浏览器即可。修改后端后使用 Ctrl+C 停止并重新启动。

第一次可先点「登录微博 → 填入我的 UID」，把起止日期设为同一天，勾选「逐日核对」。打开「运行日志 → 仅异常」查看请求和断点，展开事件可读完整字段。独立运行时可复制排障提示词。要验证「让 DSH 排障」，运行 `pnpm build`，在 DSH 的「插件 → 添加插件」中加载仓库根目录，按提示重启 DSH。

### 回归测试和本地打包

```powershell
pnpm test
npm pack
```

仓库根目录就是插件包。开发和验收使用 Node 26。TypeScript 通过 `tsc` 编译，`npm pack` 会构建宿主、工作台和 HTML 模板，并将结果与 Cordis 注册清单打包。DSH 安装时解析 npm 依赖，`better-sqlite3` 的 Windows、macOS 和 Linux 预编译绑定随包分发。

### 官方文档站

官网源码在 `website/`。修改 `website/guide/` 下的 Markdown 即可更新对应的站点页面，首页使用独立的 Vue 组件。安装仓库依赖后，在仓库根目录运行：

```sh
pnpm docs:dev
```

`pnpm docs:build` 生成静态站点到 `website/.vitepress/dist/`，`pnpm docs:preview` 可在本机预览构建结果。

## 发布

先提交要发布的代码并确认 Git 工作区干净，然后用有发布权限的账号登录 npm 官方 registry。

```sh
npm login --registry=https://registry.npmjs.org/
```

两条发布命令共用测试、打包、版本提交、上传和发布结果核对流程。`--dry-run` 只查询和预览目标版本与标签。

发布前，在 [changelog.md](changelog.md) 顶部用 `# Unreleased` 或本次的版本号作一级标题，逐条写下用户能感知的改动。发布脚本会把草稿标题替换为实际版本号。缺少说明时会在上传前提示补充。

npm 上传并核验成功后，脚本从所有已发布版本中按 SemVer 选出最高版本，包含预发布版。脚本将版本号、按北京时间计算的发布日期、变更说明和官网地址同步到 [文档站版本清单](website/public/version.json)，有变更时单独提交。推送并部署文档站后，新清单生效。

可选的 `.tgz` 安装包托管在 GitHub Releases。将 npm 发布时生成的原包作为 `v<版本号>` 的附件上传，文件名为 `stablog-4-weibo-<版本号>.tgz`。同步时先校验下载内容与 npm 的 SHA-512 是否一致，通过才写入 `downloadUrl`。没有安装包时弹窗通过 `homepageUrl` 引导用户打开官网。脚本不会自动创建 GitHub Release。

若 npm 已发布，仅需修复版本清单，运行 `pnpm run sync-version`，检查并提交清单后部署文档站即可。这个命令不会发布 npm 包或自动提交。

### Beta

```sh
pnpm run publish-beta --dry-run
pnpm run publish-beta
```

首发使用 `4.0.0-beta.1` 并发布到 `beta` 标签。当前版本尚未发布时继续使用该版本，已经发布时根据同一版本下已发布的 Beta 编号递增。

### 正式版

```sh
pnpm run publish-prod --dry-run
pnpm run publish-prod
```

把当前 Beta 的基础版本发布到 `latest` 标签，例如将 `4.0.0-beta.2` 发布为 `4.0.0`。如果版本已提交但上传失败，重新运行会继续发布同一个版本。要发布下一个正式版本，先在 `package.json` 中设置目标版本并提交。

[迁移方案](plan/任务1-迁移为dsh插件/迁移可行性分析.md)
