# Think Like Author：Zotero 插件（Zotero 7 至 10）

在 Zotero 的文献面板和 PDF 阅读器右侧栏里，调用本机的 Claude Code、Antigravity (`agy`) 或 Codex CLI，用 `think-like-author` skill 拆解当前论文。任意一条回复或整段对话都可以存为这篇论文的 Zotero 子笔记。

## 目录结构

```text
zotero-plugin/
├── addon/                    # 插件源码
│   ├── manifest.json
│   ├── bootstrap.js
│   ├── prefs.js
│   ├── locale/               # 中英文界面文案 (Fluent .ftl)
│   └── content/
│       ├── plugin.js         # 侧边栏界面、流式对话、写入 Zotero 笔记
│       ├── icon.svg          # 分区标题和右键菜单图标
│       └── sidenav*.svg      # 侧边导航图标（浅色、深色）
├── bridge/
│   ├── server.mjs            # 本地桥接服务 (127.0.0.1:17420)，零依赖
│   ├── cli-utils.mjs         # 查找本机 CLI、解析 .cmd/.ps1 启动脚本、解码 CLI 输出
│   ├── test/                 # 测试：node --test bridge/test/*.test.mjs
│   ├── sessions.json         # 每篇论文的对话记录
│   └── .bridge-token         # 桥接每次启动时生成的访问令牌
├── build.mjs                 # 打包脚本，生成 dist/think-like-author-zotero.xpi
├── start-bridge.bat          # 手动启动桥接并显示日志
└── start-bridge-silent.vbs   # 后台启动桥接
```

## 安装

1. 打开 Zotero，进入「工具 → 插件」。
2. 点右上角齿轮，选「从文件安装插件」。
3. 选择 `dist/think-like-author-zotero.xpi`。

修改源码后运行 `node build.mjs` 重新生成 `.xpi`，再按上面的步骤安装一次即可覆盖旧版本。

## 使用

选中一篇文献，或在阅读器里打开它的 PDF，然后点右侧边栏的 Think Like Author 图标。右键文献选 `Think Like Author` 也能直接开始，面板会自动滚动到这一分区。

分区里有三个入口。「分步复盘 (Mode 1)」分 4 步讲清作者的思路，每步结束后回复「继续」。「一次讲完」一次输出完整复盘。「决策闯关 (Mode 2)」在每个研究决策点先让你选，再揭晓作者的做法。下方输入框可以随时自由提问，Enter 发送，Shift+Enter 换行。

第一次提问时，插件会在后台启动 `bridge/server.mjs`，需要本机装有 Node.js 18 或更高版本。桥接随 Zotero 退出而停止。状态栏显示当前进度和已用时间，长论文的第一轮通常需要一两分钟。

对话按论文和后端分别保存。生成过程中切换文献、切换标签页或折叠分区，回复会继续生成，回到这篇论文时就能看到。同一篇论文在文库面板和阅读器里显示的是同一段对话。

每条回复下方有「复制」和「存入笔记」，底部有「整段对话存入笔记」。笔记挂在当前论文下，并带有 `think-like-author` 标签。「新对话」和三个模式按钮会清空这篇论文的当前对话，点击后需要确认。

## 配置项

在 Zotero「设置 → 高级 → 配置编辑器」里搜索 `think-like-author`：

| 配置项 | 作用 | 默认值 |
|---|---|---|
| `extensions.zotero.think-like-author.backend` | 使用的 CLI：`claude`、`agy` 或 `codex`。侧边栏下拉框会同步修改它 | `claude` |
| `extensions.zotero.think-like-author.bridgeUrl` | 桥接地址 | `http://127.0.0.1:17420` |
| `extensions.zotero.think-like-author.bridgeScript` | `server.mjs` 的完整路径。留空时依次查找 `~/.agents/skills/`、`~/.claude/skills/`、`~/.codex/skills/` 下的 `think-like-author/zotero-plugin/bridge/server.mjs` | 空 |
| `extensions.zotero.think-like-author.nodePath` | `node` 可执行文件的完整路径。留空时从 `PATH` 和常见安装目录查找 | 空 |

## 访问控制

桥接只监听 `127.0.0.1`。除 `/health` 外，每个请求都要带上 `bridge/.bridge-token` 里的令牌，插件会自动读取这个文件。桥接还会校验 `Host` 请求头，并拒绝来自网页的请求，因此浏览器里的网页无法驱动本机的 CLI。

## 排错

| 现象 | 处理 |
|---|---|
| 提示没有找到 Node.js | 安装 Node.js，或设置 `nodePath` |
| 提示没有找到桥接脚本 | 设置 `bridgeScript` |
| 提示某个 CLI 未安装 | 在下拉框换一个后端，或安装对应的 CLI 并在终端里登录 |
| 回复报错 | 错误原文显示在回复气泡和输入框下方。双击 `start-bridge.bat` 可以看到桥接的完整日志 |
| 提示端口上运行着旧版桥接 | 关闭之前打开的 `start-bridge` 窗口，再提问一次 |
| 17420 端口被其他程序占用 | 在配置编辑器里把 `bridgeUrl` 改成其他端口（如 `http://127.0.0.1:17421`），插件后台自启桥接会自动切到新端口 |

Zotero 的「帮助 → 调试输出记录」里，以 `[ThinkLikeAuthor]` 开头的行是插件和桥接的日志。
