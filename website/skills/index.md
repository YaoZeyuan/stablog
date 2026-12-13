---
title: 排障日志与故障复盘
description: 下载 diagnostic-logging，学习怎样让 AI 从脱敏日志还原一次操作，解释缓存、请求和重试的原因，并把结论写成回归测试。
---

# 排障日志与故障复盘

明明有缓存，为什么还在发请求？任务超时后，点重试会不会重复写入？`diagnostic-logging` 帮 AI 找到做决定时的证据，区分已知事实和待验证的猜测。它可以单独用在其他项目中。

<a class="skill-download" href="/skills/diagnostic-logging.zip" download>下载 diagnostic-logging.zip</a>

## 在项目中使用

解压后保留整个 `diagnostic-logging/` 文件夹。以 [Codex](https://developers.openai.com/codex/skills/) 为例，将文件夹放到目标项目的 `.agents/skills/` 下，确认能看到 `.agents/skills/diagnostic-logging/SKILL.md`。

可以先让 AI 只读检查一条具体的业务链路。

```text
请用 $diagnostic-logging 审查这个项目中任务中断后恢复的过程。
只给你任务编号和脱敏日志，能判断最后一次成功写入在哪里、
哪些操作会被重试、重试是否会造成重复吗？
请列出已有证据、还缺的字段和最小验证步骤。先不要改代码。
```

如果工具不支持自动识别 Skill，也可以让它直接阅读解压后的 `SKILL.md`，按其中的步骤排查。下面两个案例取自稳部落的开发经历，示例日志使用虚构编号。

<!--@include: ../../skills/diagnostic-logging/references/examples.md-->

## 查看 Skill 原文

<<< ../../skills/diagnostic-logging/SKILL.md

<style scoped>
.vp-doc a.skill-download {
  display: inline-block;
  padding: 9px 18px;
  border-radius: 8px;
  background: var(--forest);
  color: white;
  font-weight: 600;
  text-decoration: none;
}
.vp-doc a.skill-download:hover { background: var(--vp-c-brand-2); }
.vp-doc [class*='language-'] pre code {
  width: 100%;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
