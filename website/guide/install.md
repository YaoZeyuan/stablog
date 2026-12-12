---
title: 安装与登录
description: 在 DeepSeek Harness 中安装稳部落，打开工作台并登录微博。
---

# 安装与登录

稳部落是运行在你电脑上的 [DeepSeek Harness（DSH）](https://www.deepseek.com/harness/)插件。发送这段话，就能让 DSH 帮你安装。


```text
请在我当前的 DeepSeek Harness 中安装稳部落（微博备份工作台）。
用 DSH 自带的 plugin_manager 管理当前 profile。先用 list_bundles 检查 stablog-4-weibo。
如果还未安装，调用 install_bundle，target 为 stablog-4-weibo，registry 为 https://registry.npmmirror.com。
如果已安装但未启用，用 set_bundle 为 stablog-4-weibo 设置 enabled=true。
如果 DSH 请求审批，请让我在 DSH 中确认。安装后检查实际版本和启用状态。
安装并启用后，告诉我从左下角点「稳部落」。工具提示需要重启时，请告诉我重启。
如果会话没有插件管理工具，请指引我在「插件 → 添加插件」中输入 stablog-4-weibo。
```

> 或直接打开 **插件 → 添加插件**，输入 `stablog-4-weibo`。安装完成后，按 DSH 的提示重启，进入会话并展开左侧栏。点击底部的 **稳部落**，即可打开工作台。


## 准备本机环境

| 系统    | DSH                                                                          | 登录微博用的浏览器       |
| ------- | ---------------------------------------------------------------------------- | ------------------------ |
| Windows | 桌面版或本机 Web 版                                                          | Edge 或 Chrome           |
| macOS   | 桌面版或本机 Web 版，登录钥匙串可用                                          | Chrome 或 Edge           |
| Linux   | 本机 Web 版，图形桌面会话，已安装 `secret-tool` 并启用 Secret Service 密钥环 | Chrome、Edge 或 Chromium |

插件适配的 DSH 版本范围是 `>=0.2.2-rc.5 <0.3.0`。如果还没有安装 DSH，先按其项目说明准备本机环境。 [DSH 官方项目](https://github.com/deepseek-ai/deepseek-harness)


## 登录微博

1. 在工作台点击 **登录微博**。稳部落会打开一个独立的浏览器窗口。
2. 在微博官方页面完成登录和验证。如果随后打开的网页版微博提示登录，请使用同一账号。确认可以读取网页版微博后，插件会保存登录状态并关闭窗口。
3. 回到工作台，看到 **微博已登录** 和账号 UID 即可开始。以后点击 **检查登录**，弹窗会显示当前结果。

重启 DSH 时，稳部落会自动检查保存在本机的登录状态。若微博要求重新登录，回到这里用原账号登录即可。

接下来可以用一个主页链接试做第一次备份。 [创建备份任务](./backup)
