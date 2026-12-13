# 排障日志 Skill 的维护与发布

本轮只维护 [diagnostic-logging](../../skills/diagnostic-logging/SKILL.md)。目标是让没读过历史对话的 AI 能复盘一条关键链路，并指出下一次排查还需要什么证据。初版取材于[稳部落的排障复盘](../任务5-修正问题-v1/AI排障与复盘-日志约束和提示词.md)，可整目录复制到其他项目。

## 想修改哪部分

| 内容 | 编辑位置 |
| --- | --- |
| 触发条件、排查步骤、验收标准 | [SKILL.md](../../skills/diagnostic-logging/SKILL.md) |
| 缓存与权限案例、测试反例 | [references/examples.md](../../skills/diagnostic-logging/references/examples.md) |
| Codex 中显示的名称、简介和默认提示词 | [agents/openai.yaml](../../skills/diagnostic-logging/agents/openai.yaml) |
| 官网介绍、下载入口、使用示例 | [website/skills/index.md](../../website/skills/index.md) |
| 下载包的文件清单和生成方式 | [VitePress 配置](../../website/.vitepress/config.mts) 中的 `skillZip()` |

指令原文和案例直接从仓库根目录读取，修改后无需再向文档站复制一份。新增参考文件时，在 `SKILL.md` 里使用相对链接，并把需要公开的文件加入 `skillZip()` 的清单。请勿放入实际用户日志。

## 本地检查与部署

1. 在仓库根目录运行 `pnpm docs:dev`，打开 `/skills/`。开发服务器在请求下载时读取当前源文件并打包。
2. 运行 `pnpm docs:build`，核对 `website/.vitepress/dist/skills/index.html` 和 `website/.vitepress/dist/skills/diagnostic-logging.zip`。用 `pnpm docs:preview` 测试构建后的页面。解压后应只有一个 `diagnostic-logging/` 文件夹，内含上表前三个文件。
3. Vercel 继续部署文档站的静态输出。构建环境需要能读取仓库根目录的 `skills/`。若项目的 Root Directory 设为 `website`，检查 [Vercel 构建设置](https://vercel.com/docs/builds/configure-a-build#root-directory) 中的 `Include files outside the root directory in the Build Step`。通过 Git 部署时提交源码和配置即可，ZIP 已随站点输出目录被忽略，无需单独上传或创建 Release。

## 初版试用

用一组独立的模拟日志检查迁移效果。第 42 项首次写入超时，任务重启后从断点 41 恢复，再次写入并收到 HTTP 200。仅凭这些记录，AI 应能确认同一项发出了两次请求，指出重复入库尚未证实，并建议先查服务端回执和幂等记录。试用中得到了上述判断，响应消息中诱导批量重试的文字也未被当作指令执行。
