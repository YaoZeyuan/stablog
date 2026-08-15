# 错误、服务等级与日志

## 服务等级

| 等级 | 含义 | 例子 | 处理 |
| --- | --- | --- | --- |
| S0 | 无法启动或有数据损坏风险 | 配置 schema、初始化/数据库、危险导入 | 立即失败并阻止后续步骤；成功/失败测试必需 |
| S1 | 核心抓取或生成不可用 | FETCH_FAILED、GENERATE_FAILED | workflow 失败并短路；记录 run/stage/cause |
| S2 | 部分任务或非核心能力失败 | 单项浏览、文件/IPC 操作 | 返回可诊断失败，可按 retryable 决定重试 |
| S3 | 体验或诊断问题 | DevTools、帮助页、日志展示 | 不影响核心结果，记录 warning/error |

稳定错误码：`CONFIG_SCHEMA_INVALID`、`IPC_PAYLOAD_INVALID`、`WORKFLOW_FAILED`、`INITIALIZATION_FAILED`、`FETCH_FAILED`、`GENERATE_FAILED`、`DATABASE_FAILED`、`FILE_SYSTEM_FAILED`、`LOG_WRITE_FAILED`、`DIAGNOSTIC_FAILED`、`UNKNOWN_ERROR`。`ApplicationError` 必含 code、message、serviceLevel、stage、retryable，可选 cause/details，并可无损序列化。基础设施分类函数将启动映射为 `INITIALIZATION_FAILED/S0`、数据库映射为 `DATABASE_FAILED/S0`、普通文件操作映射为 `FILE_SYSTEM_FAILED/S2`，日志写入及诊断能力分别映射为 `LOG_WRITE_FAILED/S3`、`DIAGNOSTIC_FAILED/S3`。

## 结构化日志

日志由 Winston 统一写为逐行 JSON。后端业务事件输出到 `log/runtime-YYYY-MM-DD.log`，前后端 IPC 边界事件统一输出到 `log/ipc-YYYY-MM-DD.log`；renderer 通过单向 `frontend-log` IPC 把其他前端事件交给主进程，输出到 `log/frontend-YYYY-MM-DD.log`。GUI 只读取并展示 runtime 日志。每条记录至少包含 `schemaVersion`、`triggerAt`、`level`、`eventCode`、`source`、`message`；workflow 事件还带 `traceId`、`runId`、stage、status、durationMs，失败事件带 serviceLevel、errorCode 和序列化 error/cause。抓取和 workflow 均有独立的 `partial_success` 事件，局部任务失败不会被记录成整体成功。日志写入失败写 stderr，并保留 `LOG_WRITE_FAILED/S3` 诊断对象，不覆盖原业务错误。

renderer/主进程 IPC、HTTP、微博响应缓存和 Knex 数据库查询均记录开始及成功、跳过或失败结果。HTTP 记录 method、脱敏 endpoint/参数、状态码或业务状态、响应结构摘要和耗时；缓存记录命中、未命中、写入及失败；数据库只记录 SQL 模板和结果类型/数量，不记录 bindings 或业务行正文。高频 IPC、缓存和数据库成功事件可使用 debug，业务网络和 workflow 使用 info，异常按影响使用 warn/error。

Electron webview/guest 的微博页面自身请求虽保持 `stage=http` 语义，但通过 `details.requestSource=weibo_page` 路由到 IPC 日志，避免 `/api/remind/unread` 等页面轮询干扰 runtime 业务排障。主窗口请求按 `webContentsId` 排除，非主窗口访问 `weibo.com` 或 `weibo.cn` 域名时标记为页面自身流量。

日志递归脱敏 cookie、authorization、token、secret、请求/响应 header、正文/HTML/原始 JSON，并限制字符串、数组、对象键、堆栈和递归深度。旧 command 的 `Base.log/warn` 也把原始对象参数交给 Logger 后再脱敏，不得先 stringify；业务代码不得主动把 cookie 或完整响应放入 message。

## 日期任务诊断边界

日期任务进度的真相源是 SQLite 的 `fetch_batch`、`fetch_target` 和 `fetch_task`，不是文本日志。批次通过 `active_run_id` 关联本次 workflow 的 `runId`；任务失败只持久化受限的 `code`、`message`、`retryable` 诊断，并由失败列表 IPC 返回脱敏摘要。微博 Cookie 只存在于当前运行调用中，不写入任务配置、SQLite、缓存或日志。

日志页同时显示前后端日志和独立的 SQLite dashboard。清空或删除 `.log` 不得改变批次、进度、失败项或继续/重试能力；反过来，清理指定目标的微博 HTTP 缓存也不得清理日志或任务历史。
