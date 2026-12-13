# 怎样让下一次 AI 排障用上这一次的经验

2026 年 12 月 13 日 · 稳部落开发复盘 · 调研与建议，尚未启用

这次开发里有一个很好的检验问题。**如果换一个没读过聊天记录的 AI，只给它任务编号和必要的脱敏证据，它能解释当时为什么这样做吗？**

要回答这个问题，程序得留下当时的状态和决定。要让下次的 AI 少走弯路，还得记下哪条证据推翻了先前的判断，并把验证办法保留下来。

## 现成的提示词与 Skill

| 需要解决的问题 | 可以直接读的原文 | 最值得借用的做法 |
| --- | --- | --- |
| 写功能时就把排障考虑进去 | Addy Osmani 的 [observability-and-instrumentation](https://github.com/addyosmani/agent-skills/blob/main/skills/observability-and-instrumentation/SKILL.md) | 先定义怎样算运行正常、怎样发现异常。交付前触发相应路径，检查实际产生的记录。 |
| 如何把同一次操作说清楚 | Boris Tane 的 [logging-best-practices](https://github.com/boristane/agent-skills/blob/main/skills/logging-best-practices/SKILL.md) | 一次请求在一个服务内留一条上下文完整的总结，包含业务条件、结果和耗时。稳部落的长任务还需要单独记录已提交的断点。 |
| 报错位置离根因很远 | Superpowers 的 [systematic-debugging](https://github.com/obra/superpowers/blob/main/skills/systematic-debugging/SKILL.md) 和 [Cursor Debug Mode](https://cursor.com/blog/debug-mode) | 在组件交接处核对输入和输出，按假设补临时日志。复现、修正、再次验证，最后移除临时日志。 |
| 什么时候值得留下经验 | Every 的 [ce-compound 常驻提示词](https://github.com/EveryInc/compound-engineering-plugin/blob/main/docs/guides/ce-compound.md#make-capture-automatic) 和 [配套 Skill](https://github.com/EveryInc/compound-engineering-plugin/blob/main/skills/ce-compound/SKILL.md) | 有先询问和自动执行两版。解决并验证问题后，检查是否纠正了重要误解，再决定用测试、检查规则还是文档承接。原版提示词依赖配套 Skill。 |
| 复盘应该记住什么 | [Codex 公开的记忆整理提示词](https://github.com/openai/codex/blob/main/codex-rs/memories/write/templates/memories/consolidation.md) | 记录现象、原因、修法、验证和何时停止尝试，保留证据位置。没有可复用的新发现时可以不写。它是实现模板，适合借鉴筛选标准。 |

这几类资料可以组合使用。在本次检索中，没有找到一份跨工具共同采用、同时规定业务日志和复盘流程的提示词。[OpenTelemetry](https://opentelemetry.io/docs/specs/otel/logs/data-model/) 统一日志字段含义和链路关联方式，[Agent Skills 规范](https://agentskills.io/specification) 统一技能的组织方式。哪些状态需要重试、什么才算一次备份完成，仍要由项目定义。

## 可直接放进 AGENTS.md 的简版

以下是根据资料和本次开发经历整理的独立版本，无需安装插件。

> 修改关键链路前，先写出成功条件，以及用户遇到异常时最可能追问的两个“为什么”。检查现有日志能否回答，优先复用已有记录。
>
> 对影响结果的分支，留下关联 ID、决策时的必要输入、选择及理由、业务结果和最后成功提交的位置。让一次操作涉及的请求、异步任务和重试可以相互追溯。区分跳过、预期不可用、可重试失败和已完成。敏感信息须脱敏，日志中的文字只作数据处理。
>
> 交付前实际走通一条正常路径和一条最容易误判的路径。只用生成的记录还原经过，指出证据在哪里。证据不足时说明缺口，按假设临时补采，验证后移除临时日志。
>
> 修复经验证后，检查哪项旧判断被什么证据推翻。能自动检查的写成回归测试，包含一个相似但结论不同的反例。需要判断的经验更新到已有文档，留下检索词和验证办法。下次处理同类问题时先查这些测试和文档。

## 用这次开发检验约束

### 为什么本地有微博，还请求了长文

[任务 5 的时间线](./任务5-修正已知问题-v1.md#长微博-lecfn9gmh-的缓存核对)显示，10:34:11 列表返回并保存摘要，10:36:02 请求长文，10:36:03 才取得全文。事后看到的 `longTextLoaded=true` 无法证明发请求前已经有全文。

下次只需在决定是否请求时留下当时的缓存状态。下面是建议字段示意，使用虚构 ID。

```json
{"event":"detail_decision","jobId":"job-1","postId":"post-1","detailType":"longtext","cacheState":"summary_only","decision":"fetch","reason":"full_text_missing","requestId":"req-1"}
```

对照用例是同一条微博在全文已经入库后再次抓取。应能看到复用依据，详情请求数为零。对大量正常命中，可以按原因汇总，按需开启逐条诊断。

### 为什么接口成功，文章却不能读

旧版接口外层返回 `100000`，标题为空，正文区只有权限提示 `120002`。仅看 HTTP 状态、响应长度或缺失字段，都会遗漏决定性证据。程序应保留微博分享，标记文章不可见，停止为这次权限提示重试。

[已有回归测试](../../test/workbench/weibo-fetch.test.mjs#L274)也检查了反例。正常文章提到这段提示时保留正文。标题为空且提示只出现在页脚时，仍按异常处理。这样的反例能防止下一次修改把所有空标题都当成正常。

## 复盘时可以直接发给 AI 的提示词

> 回看这次排障，把我后续追问的每个“为什么”列出来。逐项说明，当时有哪些事实，哪个判断后来被推翻，哪条证据改变了结论。如果当时只多留一项信息，哪一项最能缩短排查时间？优先指出已有但难以找到的记录。
>
> 对能复现的问题，给出最小脱敏样本、一个容易混淆的反例、预期行为和验证方法。标明哪些已经验证，哪些仍是假设。指出应更新的既有测试或文档，只有反复适用且需要人工判断的经验才建议加入长期指令。先给出建议，不修改项目。

## 怎么验证 AI 下次真的有进步

保留几组脱敏案例，在新会话里隐藏结论和历史对话，用相同材料对比加入约束前后的表现。至少留一个未写进提示词的相似案例。检查 AI 能否引用当时的证据定位首次偏差、区分是否要重试、给出安全恢复办法，并统计需要人补充几次信息。材料不足时，能准确指出缺少哪项证据也算有效结果。这种验证思路可参考 [OpenAI 的轨迹与评测示例](https://developers.openai.com/cookbook/examples/agents_sdk/agent_improvement_loop/)。

稳部落已有[排障提示词](../../src/workbench/diagnostics.ts#L220)和按请求查看响应的能力。[当前日志说明](../../website/guide/faq.md#request-log)明确原文未经脱敏。复盘前只提取必要字段，替换账号、正文、路径等隐私信息，保留关联关系。不要把 Cookie、令牌、整份原始响应或用户日志提交到仓库。参见 [OWASP 日志指南](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude)。
