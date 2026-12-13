## 案例一 · 本地已有记录，为什么还要请求全文？

排查时看到数据库里有全文。先保留两种解释，缓存命中后仍然发了请求，或者这次请求刚好补齐了全文。要区分它们，关键是找到决定发请求时读到了什么。

下面用虚构编号展示同一天的两次执行。各行时间采用同一个时区，字段可替换为项目已有名称。

```jsonl
{"time":"10:34:11","job":"j1","item":"p7","event":"committed","state":"summary_only"}
{"time":"10:36:02","job":"j1","item":"p7","event":"detail_decision","state":"summary_only","action":"fetch","reason":"full_text_missing","request":"r1"}
{"time":"10:36:03","job":"j1","item":"p7","event":"response","request":"r1","http":200,"hasFullText":true}
{"time":"10:36:03","job":"j1","item":"p7","event":"committed","state":"full_text","request":"r1"}
{"time":"10:40:00","job":"j2","item":"p7","event":"detail_decision","state":"full_text","action":"reuse","reason":"complete"}
{"time":"10:40:01","job":"j2","item":"p7","event":"completed","detailRequests":0,"reused":1}
```

**结论**　`j1` 在 10:36:02 决定请求时只有摘要。`r1` 返回后，10:36:03 才提交全文。事后查询到的完整记录与这次请求并不矛盾。

**反例**　`j2` 开始时已有全文。在隔离测试里让请求桩统计调用次数，断言次数为零，并与结束记录核对。仅凭没找到请求日志，无法排除日志被采样的可能。

**复用办法**　下次排查“明明有缓存”时，先查 `detail_decision` 和前一次提交的顺序。若缺少决定时的状态，保留疑问，用只有摘要和已有全文两份输入重跑测试。

## 案例二 · 接口成功，为什么没有导出文章正文？

某旧版文章接口可以在外层返回成功，同时在正文区给出权限提示。复现时用响应结构和提示位置代替整份正文。下表中的错误码只适用于这个案例。

```jsonl
{"job":"j3","item":"p8","request":"r2","event":"response","http":200,"code":"100000","titleEmpty":true,"bodyKind":"notice_only","noticeCode":"120002"}
{"job":"j3","item":"p8","request":"r2","event":"article_decision","outcome":"unavailable","reason":"permission_notice","action":"keep_share","retry":false}
{"job":"j3","item":"p8","event":"committed","shareSaved":true,"articleSaved":false}
```

**结论**　`r2` 收到了响应。标题为空，正文区只有已知的权限提示。任务保留了分享记录，本次不再重试。统计时应能区分“分享已保存”和“正文已取得”。

| 测试输入 | 预期结果 |
| --- | --- |
| 空标题，正文区只有已知权限提示 | 标记正文不可用，保留分享，停止本次重试 |
| 正常文章在段落里引用了同一提示 | 保存正文，不能因命中关键词而丢弃 |
| 空标题，提示仅出现在页脚 | 仍按结构异常处理，记录缺失字段和提示位置 |

**复用办法**　把传输状态、业务结果、实际保存内容分开验证。更换接口或版本时重新核对响应约定，避免把其他未知响应也归入已知的权限限制。
