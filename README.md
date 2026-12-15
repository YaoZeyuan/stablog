# 稳部落

稳部落可以在 Windows 和 macOS 独立运行，也可以作为 DeepSeek Harness（DSH）插件使用。用它备份微博、浏览本地档案，默认导出可搜索正文的 PDF，还可选择纯文本（`.md`）和离线 HTML 电子书，三种格式可多选。

[下载桌面版](https://stablog.yaozeyuan.online/desktop.html) · [安装 DSH 插件](https://stablog.yaozeyuan.online/guide/install.html#prompt) · [备份微博](https://stablog.yaozeyuan.online/guide/backup.html) · [浏览档案与导出](https://stablog.yaozeyuan.online/guide/archive.html) · [常见问题](https://stablog.yaozeyuan.online/guide/faq.html) · [更新日志](https://stablog.yaozeyuan.online/changelog.html)

## 安装

### Windows 和 macOS 桌面版

[官网下载页](https://stablog.yaozeyuan.online/desktop.html)会推荐适合当前电脑的安装包。要给另一台电脑下载，点「更多」。Windows 版沿用 3.x 安装标识，安装前请先从旧版导出 JSON 到安装目录外，退出旧版。macOS 版没有 Apple 开发者签名。更新时点「下载新版」，在浏览器中下载对应的 EXE 或 DMG，退出旧版后手动安装。

桌面版与 DSH 分别保存账号、任务和档案，两边可以通过 JSON 转移档案。Windows 桌面版使用 `%LOCALAPPDATA%\stablog-desktop`，Mac 使用 `~/Library/Application Support/stablog-desktop`。

### DSH 插件

打开[安装指南](https://stablog.yaozeyuan.online/guide/install.html#prompt)，点击「复制 DSH 安装提示词」，在 DSH 中新建对话，粘贴并发送。遇到安装审批时请在 DSH 中确认。已经安装过的用户请看[更新步骤](https://stablog.yaozeyuan.online/guide/install.html#update)。

从 4.2.2 起，DSH 插件的包名改为 `dsh-plugin-stablog`。如果已安装 `stablog-4-weibo`，请等备份和导出完成，在「本地档案」中导出 JSON 备份，停用旧插件后再添加新插件。

需要手动安装时，在 DSH 的「插件 → 添加插件」中输入 `dsh-plugin-stablog@latest`，DSH 会从 [npm](https://www.npmjs.com/package/dsh-plugin-stablog) 下载并安装。试用 Beta 版时输入 `dsh-plugin-stablog@beta`。[DSH 插件管理工具](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/boot/plugin-manager/README.zh.md)

| 系统 | 本机环境 | 默认数据目录 |
| --- | --- | --- |
| Windows | DSH Desktop 或本机 DSH Web，已安装 Edge 或 Chrome | `%LOCALAPPDATA%\stablog` |
| macOS | DSH Desktop 或本机 DSH Web，已安装 Chrome 或 Edge，登录钥匙串可用 | `~/Library/Application Support/stablog` |
| Linux | 本机 DSH Web，具有图形桌面会话、Chrome、Edge 或 Chromium，以及 `secret-tool` 和可用的 Secret Service 密钥环。Ubuntu / Debian 的工具包名为 `libsecret-tools` | `$XDG_DATA_HOME/stablog`，默认 `~/.local/share/stablog` |

使用 DSH 命令行时，可将 npm 上的正式版添加到 Web profile。

```sh
dsh plugin --profile web add dsh-plugin-stablog@latest
dsh --profile web
```

打开一个 DSH 会话，再点左下角独占一行的「稳部落」进入工作台。后台子进程使用 DSH 宿主的 Node 运行时。

## 使用

1. 点击「登录微博」，在独立浏览器窗口完成微博登录。如果网页版提示再次登录，请使用同一账号。后台确认并保存 Cookie 后会关闭窗口。
2. 在「备份配置」中粘贴微博主页链接或填写 UID，每行一个。选择「抓取日期范围」，包含起止两天。
3. 在「导出格式与拆分配置」中勾选需要的格式。默认按发布时间从旧到新排列。展开「高级选项」可调整导出日期、排序和收录范围。
4. 点击「创建备份任务」。表单下方只显示正在运行的任务，最多同时显示一项抓取和一项导出。
5. 在「任务中心」查看全部任务，可按状态筛选，每页 10 条，支持跳页。

每卷生成后就能在任务卡上打开。

- **PDF 和纯文本** 生成后，点「保存 PDF」或「保存纯文本」可另存一份，点右侧的「打开」即可用系统默认应用阅读。PDF 可按年、月、日三级书签跳转。
- **HTML** 每卷一个文件夹。点击「打开」进入该卷文件夹，双击 `index.html` 即可按日历阅读。转移时请复制整个文件夹。[试读电子书目录](https://stablog.yaozeyuan.online/showcase/book/index.html)
- **多卷任务** 导出结束后，含 HTML 时点「打开任务文件夹」自行复制。只有 PDF 或纯文本时，点「保存全部」可将所有分卷另存为一个 ZIP。

在「备份配置 → 查看缓存」中可以查看电子书数量和占用空间。点「打开缓存所在文件夹」，进入「稳部落输出的电子书」。任务文件夹按 `昵称(UID)-生成于-YYYY-MM-DD` 命名，重名时依次追加 `-v1`、`-v2`。清空缓存默认保留电子书，勾选「同时删除生成的电子书」并确认后才会删除。

每个账号的不同格式分别从第 1 卷开始编号。卷名包含账号名、UID、卷号、本卷微博条数和实际起止日期。PDF 在该账号导出结束后补上总卷数。只有一卷时也会标明 `第001卷(共001卷)`。勾选「按年分卷」后，每年单独保存。

| 文件 | 分卷规则 |
| --- | --- |
| PDF | 默认 250 MB，按年分卷默认 5,000 MB。可设 100 至 5,000 MB（1 MB 为 1,000,000 字节）。每卷条数可设 1 至 500,000 条，留空不限条数 |
| 纯文本（`.md`） | 每个账号一个文件，按年分卷时每个有微博的年份一个文件 |
| HTML 文件夹 | 每卷默认 5,000 条，可填写更大的正整数，不限体积 |

PDF 达到大小或条数上限时另起一卷。若单条微博就超过大小上限，会完整保留该条微博，单独成卷并提示超限。

PDF 可搜索中文正文，转发链中的图片直接展开。只要一张配图的高度超过宽度的两倍，整条微博的配图都改为一行一张。普通照片每行最多两张。图片中的文字不会自动识别。

PDF 和 HTML 的「图片清晰度」默认选「自动」，超过 300 KB 的图片转为 JPEG，宽度最多 2048 像素。选「原图」可保留静态图片原件，选「无图」可跳过图片下载。两种带图模式都只保留 GIF 首帧，本机原图缓存不变。

已有本地档案时，输入账号 UID，勾选「跳过抓取，直接从本地数据导出」。带图的 PDF 和 HTML 仍可能需要联网下载未缓存的图片。只勾选「导出纯文本」时，无需浏览器排版或下载图片，生成的 Markdown 文件可用文本编辑器打开。

导出 PDF 需要本机安装 Edge 或 Chrome，Linux 也支持 Chromium。若未检测到浏览器，可点「下载 Chrome」，安装后点「重新检测」。也可以取消勾选「导出 PDF」，只保留纯文本或 HTML。

同时最多运行一个抓取任务和一个导出任务。上一项开始导出后，下一项即可抓取。使用已有备份导出时，只需等待前面的导出任务。

点「暂停」可稍后继续。在任务卡的「更多」菜单里点「删除任务」并确认后，该任务会停止并从列表移除，已备份的微博、图片缓存和已生成的文件都会保留。

任务卡显示整理微博、处理图片和生成所选文件的进度。图片去重后分别统计新下载、使用缓存和失败的数量。继续同一任务时，已完成且内容未变的 HTML 和 PDF 分卷可以分别复用。

工作台按卷的先后顺序预下载整项任务的图片，最多同时下载 20 张。当前卷图片处理完就开始生成 HTML 或排版 PDF，后续卷的图片继续下载。每次下载限时 10 秒。新浪图床遇到临时断连、超时等情况时，等待 5 秒再试，同一地址最多尝试 5 次（含首次）。

支持桌面端的 `weibo.com/u/UID`、移动端的 `m.weibo.cn/u/UID` 和 `m.weibo.cn/profile/UID`。昵称链接 `weibo.com/n/昵称` 及个性域名 `weibo.com/个性域名` 需要登录微博后查询。

工作台首屏的「本机备份服务」开关控制稳部落后台。重启 DSH 或备份服务后，原先运行和排队的任务都会显示为「已暂停」。在想恢复的任务上点「继续」，即可从已保存的进度续跑。新建任务照常排队执行。

桌面版和 DSH 插件分别统计四个主标签的浏览次数。工作台通过官网向 Vercel 发送对应版本和标签的固定页面路径，不发送工作台地址、会话令牌、微博或日志。[页面访问统计的范围](https://stablog.yaozeyuan.online/guide/faq.html#pageviews)

工作台顶部显示当前版本，并提供「检查更新」。关闭更新提示后，同一版本不再自动提醒。需要更新时，可手动[下载桌面版](https://stablog.yaozeyuan.online/desktop.html#update)或[在 DSH 中更新插件](https://stablog.yaozeyuan.online/guide/install.html#update)。

插件启动时会用保存的 Cookie 校验账号。登录失效时，用原账号重新登录，再到对应任务上点「继续」。每页数据与所在日期段的进度一起写入 SQLite。

日常备份直接选择抓取日期即可。工作台会沿用同一登录账号查完的历史时段，在所选范围内补查遗漏、补齐缺失的正文。上次翻页中断时，符合[接续条件](website/guide/rules.md#history)就从下一页继续。每个时段从上次实际查询日往前一个月的当天起重查。选择「全部」即可更新整个账号，旧任务不会重新启动。

想重新读取一段历史，点击「补查此段」。任务显示「待核对」时，可点击「重扫待核对时段」。

**「清空缓存，重新抓取」会删除所选博主的本地档案、旧任务和下载入口，再从头抓取。** 图片缓存、已生成的文件和日志保留。导入的微博和现已不可见的记录可能无法找回，请先导出 JSON。参阅[备份方式](website/guide/backup.md#fetch-modes)、[异常速查](website/guide/exceptions.md)和[备份与导出规则](website/guide/rules.md)。

普通备份会把连续日期合并查询，每段最多 10 年。微博较少时直接翻页，较多时按需拆到年、半年、季度、月或更短时段。倒序列表首批已覆盖的月份无需再查，最后一条所在的月份仍会读完。

点「任务明细」查看抓取进度。展开时段可查看每段的读取情况、微博显示的条数和实际找到的条数。「年度日历」按月展示全年，绿色表示已完成，灰色表示待抓取，蓝色表示微博已保存、长文或文章待补全，红色表示抓取或核对失败。选中日期可查看条数和查询时间，点「填入抓取日期」可准备单日补查。

插件内置 2,992 张微博表情，支持 7,481 个名称和别名。预览和导出都能离线读取表情，无图导出时保留表情文字。

所有列表页都成功返回且只有数量差异时，任务显示「已完成」并列出差额。微博没有说明相差的记录是否仅自己可见。

长文和文章分别显示进度。微博确认请求成功但未提供可见长文时，工作台保留列表正文并将该项记为已处理。若详情请求失败，开始导出后即可点击「重试失败详情」，只重试该任务还没补全的记录。补齐内容后请保存新任务生成的文件。

点击「检查登录」后，工作台会弹窗显示结果。登录有效时显示账号 UID。

「本地档案」默认按发布时间从旧到新展示，可以切换到从新到旧。Markdown 博文和转发原文按微博桌面版样式排版，有原文时可以切换查看并复制。导出的 HTML 也能离线查看排版和原文。

搜索当前账号的全部本地微博时，多个关键词用空格分隔。同一条微博必须包含所有关键词，正文、转发原文和文章可以分别命中。结果按当前时间顺序显示前 10 条，点击即可翻页并定位到原帖。

在「本地档案」中，选好账号后点「导出 JSON」，可按日期导出，也可留空导出该账号的全部微博。「导入 JSON」支持旧版稳部落的 `1.0.0` 格式，按微博 ID 去重，保留已有记录。迁移文件包含账号资料、微博和图片链接，不包含图片文件、登录凭据或任务进度。

「运行日志」默认每 3 秒刷新一次。关闭「自动刷新」可以停在当前内容上查看，点「刷新」可手动更新。后台记录日志和任务进度不受影响。

在「本地档案」和新导出的 HTML 里，点击「查看图片」、普通配图或文章插图即可在当前页看大图。支持放大、左右方向键切换同组图片，按 Esc 关闭。预览与导出共用磁盘缓存，首次读取新浪图床图片需联网。已导出到 HTML 文件夹的图片可离线查看。

点击「微博正文」、视频标题或带链接的视频封面，可在默认浏览器中查看原文或视频。视频只保存封面。预览区独立滚动，默认每页 20 条，可选 10、20、50 或 100 条。点击底部页码或输入页码后按 Enter 跳转。只有一页时隐藏分页栏。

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

`pnpm dev` 通过 `tsx` 直接加载后端 TS/TSX，浏览器脚本由 `esbuild` 按请求转译。开发启动不生成或清理 `dist`，也不执行全量类型检查。需要完整检查时运行 `pnpm build`。

用浏览器打开终端打印的完整本机地址，保留 `#` 后的会话标识。每次启动会分配新地址。开发用的登录信息、SQLite 和日志放在仓库下的 `tmp/workbench-dev`，与日常 DSH 档案分开。修改 `src/workbench/web` 下的页面、样式或前端脚本后刷新浏览器即可。修改后端后使用 Ctrl+C 停止并重新启动。

终端和「运行日志」的「开发工作台已就绪」事件会显示源码加载、工作台初始化和总耗时。计时从开发脚本加载源码开始，到本机端口开始监听为止，不含 pnpm 自身启动、浏览器加载和后台登录检查的等待时间。查历史耗时可在 `tmp/workbench-dev/diagnostics/service/events.jsonl` 中搜索 `dev_ready`。

第一次可先点「登录微博 → 填入我的 UID」，把起止日期设为同一天，直接创建备份任务。打开「运行日志 → 仅异常」查看请求和断点，展开事件可读完整字段。独立运行时可复制排障提示词。要验证「让 DSH 排障」，运行 `pnpm build`，在 DSH 的「插件 → 添加插件」中加载仓库根目录，按提示重启 DSH。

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

桌面版和 DSH 插件都使用[根目录 package.json](package.json) 的 `version`，更新说明只写在[文档站更新日志](website/changelog.md)。插件发布后，脚本用 npm 的发布日期和更新说明生成 [version.json](website/public/version.json)。官网首页、下载页和工作台都读这一份。根目录是 `dsh-plugin-stablog`，`packages/electron` 是私有工作区包 `stablog`。两者共用 `src` 和 `dist`，请依次构建。官网的新包名安装指引需在该包首次发布到 npm 后上线。

### 构建三个桌面安装包

1. 桌面构建仅在推送 `v*` 标签时触发。标签必须与根目录 `package.json` 的版本号一致，例如 `4.2.3` 对应 `v4.2.3`。普通分支推送只做校验。
2. 在 [Actions → Build desktop installers](https://github.com/YaoZeyuan/stablog/actions/workflows/desktop.yml) 打开对应提交的构建记录。另一个流程 **Verify the DSH npm package** 只做插件测试和 npm 打包预演。
3. 三个平台分别测试并保留 Actions 产物。全部成功后，主仓库自动把 Windows x64 的 EXE 和两种 Mac 的 DMG 上传到 Cloudflare R2。
4. 在运行摘要的「R2 公开下载」里验收三个安装包，复制摘要里的命令到本地运行，按提交更新官网清单。不要填会过期的 Actions 临时链接。
5. 运行 `pnpm docs:build`，确认[下载页](website/desktop.md)后提交并部署官网。

#### 按提交更新 version.json

在仓库根目录运行。把示例里的 `cd0c440` 换成已验收的提交哈希，支持本地 Git 能唯一识别的 7 至 40 位哈希。

```sh
# 先预览，不改文件
pnpm run sync-version --commit cd0c440 --dry-run

# 核对后写入本地清单
pnpm run sync-version --commit cd0c440
git diff -- website/public/version.json
```

命令从指定提交的 `package.json` 读取版本号，从同一提交的 `website/changelog.md` 提取对应版本标题下的摘要。`publishedAt` 使用安装包的上传日期。若只有「尚未发布」且缺少本版摘要，先归档更新日志并重新构建。

脚本会检查三个 R2 地址，再一起写入清单并保留官网首页地址。命令不需要 R2 密钥，不会自动提交或部署。**选择旧提交也会把清单切换到旧版**，请先预览。省略 `--commit` 时仍按 npm 已发布版本同步。

#### R2 上传如何配置？

在 GitHub 的 **Settings → Environments → r2** 只允许标签 `v*` 部署。按 [Cloudflare R2 API 令牌说明](https://developers.cloudflare.com/r2/api/tokens/) 创建仅授予 `stablog` 桶「对象读和写」权限的令牌。

| GitHub 环境配置 | 名称 | Cloudflare 对应字段 |
| --- | --- | --- |
| Environment variables | `R2_ACCOUNT_ID` | 账户 ID |
| Environment secrets | `R2_ACCESS_KEY_ID` | S3 客户端凭据中的「访问密钥 ID」 |
| Environment secrets | `R2_SECRET_ACCESS_KEY` | 同一组 S3 凭据中的「机密访问密钥」 |

页面顶部的「令牌值」和底部的「终结点」都不用填。请勿将凭据写入代码或日志。若同步任务报签名错误，重新保存同一组 S3 凭据后，在当次运行中选择 **Re-run jobs → Re-run failed jobs**，可以复用已经构建好的安装包。

同一次上传共用一个 `版本号-YYYY-MM-DD-毫秒时间戳/` 目录，例如 `4.2.4-2026-12-15-1797300642770/`。日期和时间戳取自同一上传时刻，日期按上海时区计算。三个安装包都上传成功后，工作流才把提交哈希、版本号、时间戳和目录名写入 `builds/<完整提交哈希>.json`。旧索引没有 `folder` 时，`sync-version` 仍使用原来的 `版本号-毫秒时间戳/` 目录。同一提交重跑成功后，索引指向最近成功上传的目录，旧链接仍然可用。上传中断时保留上次成功的索引。

`cdn-stablog.bookflaneur.cn` 公开提供桶内文件，包括还没写入官网清单的构建和索引。工作流不会删除历史文件、修改官网、创建 GitHub Release 或发布 npm 包。

| JSON 字段 | 安装包 | 如何更新 |
| --- | --- | --- |
| `downloads.win-x64` | `stablog-X.Y.Z-win-x64.exe` | 在浏览器中下载，手动安装 |
| `downloads.mac-arm64` | `stablog-X.Y.Z-mac-arm64.dmg` | 在浏览器中下载，手动安装 |
| `downloads.mac-x64` | `stablog-X.Y.Z-mac-x64.dmg` | 在浏览器中下载，手动安装 |

桌面安装包尚未就绪时，当前版本的地址留 `null`，桌面端不会提示升级。如果 npm 先发版，同步脚本会在 `previousDesktop` 中保留上次的桌面版本和下载地址，官网仍可下载并标明实际版本。按提交同步新安装包后，三个地址一起更新，旧版记录自动移除。无需手填文件大小、校验值或额外的更新文件。

本地用 Node.js 26 和 pnpm 11，在对应系统上执行相同命令，每次只构建本机架构。

```sh
pnpm build:electron
pnpm test:electron
pnpm prepare:electron
```

产物位于 `packages/electron/release`。仅构建解压目录可以使用 `pnpm build:electron --dir`。`pnpm test:electron` 使用独立临时目录检查页面、更新入口、JSON 读写和退出。`pnpm prepare:electron` 校验完整安装包并打印发布信息，不上传文件或写入官网。Windows 签名构建可配置 `WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD` 和 `STABLOG_PUBLISHER_NAME`。

### DSH 插件

执行 `pnpm build:dsh` 编译本地插件。开发时如需在 DSH 中验证未发布的代码，在仓库根目录运行 `npm pack`，再在「添加插件」中输入生成的 `.tgz` 的绝对路径。

正式发布可用 `pnpm publish:dsh`，它和 `pnpm run publish-prod` 调用同一套脚本。

先提交要发布的代码并确认 Git 工作区干净，然后用有发布权限的账号登录 npm 官方 registry。

```sh
npm login --registry=https://registry.npmjs.org/
```

两条发布命令共用测试、打包、版本提交、上传和发布结果核对流程。`--dry-run` 只查询和预览目标版本与标签。

发布前，在[文档站更新日志](website/changelog.md)的页标题下添加 `## 尚未发布`、`## Unreleased` 或本次版本号（如 `## 4.1.2`）。紧接着用顶格的纯文本列表写更新弹窗摘要，每条占一行。从第一个三级标题开始的详细说明只在文档站显示。发布脚本会把草稿标题替换为实际版本号，缺少摘要时会在上传前提示补充。

npm 上传并核验成功后，脚本从所有已发布版本中按 SemVer 选出最高版本，包含预发布版。脚本将版本号、发布日期、变更说明和官网地址同步到 [文档站版本清单](website/public/version.json)，有变更时单独提交。推送并部署文档站后，新清单生效。

DSH 插件通过 npm 分发，版本清单只维护三个桌面安装包的下载地址。用户可以复制官网的安装提示词，或在 DSH 的「插件 → 添加插件」输入 `dsh-plugin-stablog@latest`。更新时可从工作台打开 DSH 插件详情页，也可以复制更新提示词。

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
