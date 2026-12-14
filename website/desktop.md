---
title: 下载与安装
description: 选择稳部落 Windows x64、Apple 芯片 Mac 或 Intel Mac 安装包，查看 DSH 插件安装步骤和档案转移方法。
---

<script setup>
import ReleaseDownloads from './.vitepress/theme/ReleaseDownloads.vue'
</script>

# 下载与安装

想双击图标直接打开稳部落，选 **Windows 或 macOS 桌面版**，无需安装 DSH 或 Node.js。已经在用 DeepSeek Harness（DSH），可以[复制安装提示词](./guide/install#prompt)，在 DSH 中新建对话，粘贴并发送。

## 选哪个安装包？ {#download}

<ReleaseDownloads />

点 **更多** 可以选择其他系统的安装包，或查看 DSH 安装步骤。

在 Mac 上，点左上角的 **苹果菜单 → 关于本机**。「芯片」一栏写着 Apple M1、M2 等型号，选 **Apple 芯片（arm64）**。如果看到「处理器」一栏写着 Intel，选 **Intel（x64）**。[查看 Apple 的机型说明](https://support.apple.com/zh-cn/116943)

## 第一次使用桌面版 {#install}

::: warning 已经装过稳部落 3.x？
新版会覆盖旧版程序。请先在旧版中导出 JSON 档案，把备份文件存到安装目录以外的位置，再退出旧版。安装后，在「本地档案」里导入 JSON，核对微博条数和日期范围。
:::

- **Windows** 双击下载的 `.exe` 文件，按提示安装。
- **macOS** 打开下载的 `.dmg` 文件，将「稳部落」拖到「应用程序」文件夹。当前版本没有使用 Apple 开发者证书签名，macOS 可能会阻止打开。遇到这种情况也可以使用 [DSH 插件](./guide/install)。

打开「稳部落」，点击 **登录微博**，在微博官方页面完成登录。登录和生成 PDF 时会用到电脑上的 Edge 或 Chrome。

在 **备份配置** 中填入主页链接或 UID，第一次可以先选「近 7 天」。到 **任务中心** 查看进度和保存文件。

[如何备份微博](./guide/backup) · [如何浏览和导出档案](./guide/archive) · [页面访问统计的范围与开关](./guide/faq#pageviews)

## DSH 里的微博会自动出现吗？

桌面版与 DSH 插件（`dsh-plugin-stablog`）分别保存数据。已有的 DSH 任务和登录状态不会转过来。桌面版把数据保存在以下目录。

| 系统 | 桌面版数据目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\stablog-desktop` |
| macOS | `~/Library/Application Support/stablog-desktop` |

要转移微博，请在原工作台打开 **本地档案 → 导出 JSON**，然后在另一边选择 **导入 JSON**。JSON 包含账号资料、正文和图片链接。需要离线看图时，请另外保存带图的 PDF 或 HTML 电子书。

## 怎样更新？ {#update}

桌面版启动时会检查更新，之后每 6 小时检查一次。点击 **稍后**，同一个版本就不会再次自动提醒。需要下载时，点击版本号旁的 **检查更新** 即可再次查看。

桌面版和 DSH 插件共用[更新日志](./changelog)。只有当前系统和架构已有新版安装包时，桌面版才会提示下载。点击 **下载新版**，系统浏览器会打开对应的下载地址。如果打开的是网盘分享页，在页面里选择下载即可。

下载后，请等正在进行的备份和导出结束，再退出稳部落。

- **Windows** 双击下载的 EXE，根据提示完成安装。
- **macOS** 打开对应芯片的 DMG，把新版拖到「应用程序」文件夹，替换旧版。
- **DSH 插件** 请在 [DSH 中单独更新](./guide/install#update)。
