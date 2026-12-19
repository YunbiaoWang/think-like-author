# Think Like Author：Zotero 插件（Zotero 7 至 10）

在 Zotero 的文献面板和 PDF 阅读器右侧栏里，调用本机的 Claude Code、Antigravity (`agy`) 或 Codex CLI，用 `think-like-author` skill 拆解当前论文。单条回复、划选的文字、勾选的几条消息或整段对话，都可以存入这篇论文的 Zotero 笔记。

`.xpi` 安装包自带本地桥接和 `think-like-author` skill。只用 Zotero 的用户不需要 `git clone`，本机准备好两样东西即可：

- Node.js 18 或更高版本；
- 至少一个已在终端里登录的 CLI：Claude Code、Antigravity (`agy`) 或 Codex。

从 0.4.0 起，Zotero 自动更新插件时，界面、桥接和 skill 一起升级，不用重启 Zotero（见「更新时切换桥接」）。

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
│   └── test/                 # 测试：node --test bridge/test/*.test.mjs
├── build.mjs                 # 打包脚本：生成 .xpi，并更新 update.json
├── update.json               # Zotero 自动更新读取的版本、下载地址和 SHA-256
├── dist/think-like-author-zotero.xpi
├── start-bridge.bat          # 手动启动桥接并显示日志（开发用）
└── start-bridge-silent.vbs   # 后台启动桥接（开发用）
```

`.xpi` 里的内容：

| 位置 | 内容 |
|---|---|
| 根目录 | `addon/` 下的全部文件 |
| `bridge/` | `server.mjs`、`cli-utils.mjs` |
| `skill/` | 仓库根目录的 `SKILL.md` 和 `references/*.md` |
| `runtime-manifest.json` | 插件版本，以及 `bridge/`、`skill/` 下每个文件的 SHA-256 |

## 安装

1. 打开 Zotero，进入「工具 → 插件」。
2. 点右上角齿轮，选「从文件安装插件」。
3. 选择 `dist/think-like-author-zotero.xpi`。

之后的版本由 Zotero 自动更新。Zotero 从 `update.json` 读取新版本的下载地址和 `update_hash`，下载的 `.xpi` 与这个 SHA-256 不符时拒绝安装。

## 桥接和数据存放在哪里

插件启动时把 `.xpi` 里的 `bridge/` 和 `skill/` 解压到 Zotero 的本地配置目录（profile），对话记录也放在这里：

```text
<Zotero profile>/think-like-author/
├── runtime/                  # 每次插件更新时替换
│   ├── bridge/server.mjs, cli-utils.mjs
│   ├── skill/SKILL.md, references/*.md
│   └── runtime-manifest.json
└── data/                     # 插件更新时保留
    ├── sessions.json         # 每篇论文的对话记录
    └── .bridge-token         # 桥接每次启动时生成的访问令牌
```

Windows 上 profile 通常在 `%APPDATA%\Zotero\Zotero\Profiles\<随机名>.default\`。Zotero 数据目录可能放在坚果云、Dropbox 等同步盘里，而对话记录和访问令牌只属于本机，所以放在 profile 里。

插件每次启动都会核对 `runtime/`：版本或任一文件的 SHA-256 与安装包不一致、文件缺失时，逐个重写文件，最后写 `runtime-manifest.json`。解压中途被打断，下次启动会重新解压。

从 0.3.0 及更早版本升级时，如果 `data/` 里还没有 `sessions.json`，插件会把 `~/.agents/`、`~/.claude/` 或 `~/.codex/` 下 `skills/think-like-author/zotero-plugin/bridge/sessions.json` 里的对话复制过来一次，原文件保持不动。

卸载插件会删除 `runtime/` 和 `.bridge-token`。`data/sessions.json` 保留，重新安装后对话还在；不需要时可以手动删除 `think-like-author` 文件夹。

### 更新时切换桥接

Zotero 运行中装上新版插件后，插件检查端口上的桥接版本。版本不同时，插件用已知位置的令牌调用桥接的 `POST /shutdown`，等端口释放后启动新版桥接。旧桥接正在生成回复时会答复 `409`，插件不打断它：这一轮继续用旧桥接回答，状态栏说明原因，下次提问再切换。

从 0.3.0 及更早版本升级时，如果端口上是手动打开的 `start-bridge` 窗口，或插件找不到它的令牌，插件会提示关闭旧窗口或重启 Zotero。只需处理这一次，之后的更新都自动切换。

## 开发

修改源码后运行：

```bash
node build.mjs                      # 生成 dist/think-like-author-zotero.xpi，更新 update.json
node --test bridge/test/*.test.mjs  # 全部测试
```

`build.mjs` 要求 `bridge/server.mjs` 的 `VERSION` 与 `addon/manifest.json` 的 `version` 一致，否则停止打包。打包结果可复现：源码不变时，两次生成的 `.xpi` 逐字节相同，`update_hash` 也不变。测试会检查 `dist/` 里的 `.xpi` 是否由当前源码生成，以及 `update_hash` 是否与它的 SHA-256 一致。

想直接运行仓库里的桥接，把配置项 `bridgeScript` 设为仓库里 `bridge/server.mjs` 的完整路径。

## 使用

选中一篇文献，或在阅读器里打开它的 PDF，然后点右侧边栏的 Think Like Author 图标。右键文献选 `Think Like Author` 也能直接开始，面板会自动滚动到这一分区。

分区里有三个入口。「分步复盘 (Mode 1)」分 4 步讲清作者的思路，每步结束后回复「继续」。「一次讲完」一次输出完整复盘。「决策闯关 (Mode 2)」在每个研究决策点先让你选，再揭晓作者的做法。下方输入框可以随时自由提问，Enter 发送，Shift+Enter 换行。

第一次提问时，插件在后台用 Node.js 启动自带的桥接。桥接随 Zotero 退出而停止。状态栏显示当前进度和已用时间，长论文的第一轮通常需要一两分钟。

对话按论文和后端分别保存。生成过程中切换文献、切换标签页或折叠分区，回复会继续生成，回到这篇论文时就能看到。同一篇论文在文库面板和阅读器里显示的是同一段对话。

每条回复下方有「复制」和「存入笔记」。「新对话」和三个模式按钮会清空这篇论文的当前对话，点击后需要确认。

### 选择模型与跨后端接续

顶栏下方新增「模型」选择行，各后端独立记住上次选中的模型（发消息和「推荐笔记」都会带上 `--model`）：

- **Claude Code**：默认提供 `Opus`、`Sonnet`、`Haiku` 别名，并自动读取本机 `~/.claude/settings.json` 中已配置的模型；
- **Antigravity (`agy`)**：通过本机 `agy models` 实时读取账号可用模型列表；
- **Codex**：自动读取本机 `~/.codex/models_cache.json` 中的可见模型列表；
- 全部后端均支持「自定义模型...」手动输入任意模型 ID，也支持随时点「刷新模型」。

同一篇论文如果此前在另一个后端聊过，切到当前空白后端时会自动提示，并支持一键切换查看或把历史对话带入当前后端继续聊（原后端记录保持不动）。

### 切换或重新登录账号

在网页端或桌面端切换账号后，如果侧边栏里的 CLI 仍停留在旧账号，可以直接点顶栏的「账号」按钮查看当前后端登录状态（Claude 会显示当前登录邮箱），并点「切换 / 重登账号」：插件会在后台自动退出旧凭证并拉起系统浏览器完成新账号 OAuth 授权，登录成功后自动清理该后端的旧会话 ID（保留历史聊天记录不丢）。如果对话遇到 401/403 登录或订阅失效报错，错误气泡的「重试」旁也会直接提供「切换 / 重登账号」入口。

### 调整对话区高度

对话区下方有一条拖动手柄。上下拖动它可以改变对话区的高度，范围是 160 像素到窗口高度的 78%，最高 900 像素。松开鼠标后高度保存下来，文库面板和阅读器里的对话区用同一个高度。双击手柄恢复默认的 380 像素。手柄获得键盘焦点时，上下方向键每次调整 24 像素。

顶栏的「加高」把对话区临时拉到窗口高度的 65%（最高 760 像素），方便通读长回复。保存的高度已经达到这个值时，「加高」拉到上限。再点「还原」回到保存的高度。

### 存入笔记

五个入口对应五种方式：

| 入口 | 存入的内容 |
|---|---|
| 「推荐笔记」 | 让当前后端 AI 从整段对话里提炼 3–6 条高密度要点卡片（如核心痛点、关键取舍、隐蔽硬伤、可迁移习惯等），不修改原对话记录；自由勾选几条或点单卡「仅存这条」进入保存面板 |
| 每条回复下方的「存入笔记」 | 这一条回复 |
| 「划选存笔记」或选中后右键 | 在对话区划选文字后，可点底部「划选存笔记」，也可直接**右键选中文字**选择「划选存入笔记（编辑 / 追加）」、「直接快速存入笔记」或「复制选中文字」 |
| 「选条存笔记」 | 勾选的几条消息。每条消息前出现复选框，默认勾上全部 AI 回复，选择栏里有「全选」「仅AI回复」「清空」「保存所选」「取消」 |
| 「整段对话存入笔记」 | 全部提问和回复 |

调用失败的那一轮没有复选框，也不进入推荐提炼和整段对话的笔记。

五个入口都在对话区下方打开同一个保存面板。面板里有三项可以改：

- 保存位置：「新建子笔记」，或「追加到」这篇论文已有的一条子笔记。带 `think-like-author` 标签的笔记排在前面，最近修改的在最上。这篇论文已有这样的笔记时，默认追加到其中最近修改的一条，分步复盘的几步因此落在同一条笔记里。
- 标题：新建时是笔记标题；追加时是小节标题，可以留空。
- 正文：Markdown 文本，存入前可以删改。

点「确认存入」写入，点「取消」收起面板。追加的内容接在原笔记末尾，前面加一条分隔线，原有内容保持原样。写入失败时（例如只读的群组文库），面板显示错误原因并保留编辑过的文字。正文改过以后再点别的入口，新内容接在正文末尾。

插件写入的笔记都带 `think-like-author` 标签。对没有父条目的独立 PDF，插件新建独立笔记并把它关联到这个 PDF，之后可以继续追加到这条笔记。

## 配置项

在 Zotero「设置 → 高级 → 配置编辑器」里搜索 `think-like-author`：

| 配置项 | 作用 | 默认值 |
|---|---|---|
| `extensions.zotero.think-like-author.backend` | 使用的 CLI：`claude`、`agy` 或 `codex`。侧边栏下拉框会同步修改它 | `claude` |
| `extensions.zotero.think-like-author.model.<backend>` | 各后端选中的模型 ID（留空则跟随 CLI 默认配置）。侧边栏「模型」下拉框会同步修改它 | 空 |
| `extensions.zotero.think-like-author.bridgeUrl` | 桥接地址 | `http://127.0.0.1:17420` |
| `extensions.zotero.think-like-author.bridgeScript` | 开发用：`server.mjs` 的完整路径。设置后插件启动这份脚本，对话记录和令牌放在脚本所在目录，skill 取脚本上两级目录。留空时用插件自带的桥接 | 空 |
| `extensions.zotero.think-like-author.nodePath` | `node` 可执行文件的完整路径。留空时从 `PATH` 和常见安装目录查找 | 空 |
| `extensions.zotero.think-like-author.chatHeight` | 对话区高度（像素）。拖动手柄会同步修改它 | `380` |

## 访问控制

桥接只监听 `127.0.0.1`。除 `/health` 外，每个请求（包括 `/shutdown`）都要带上 `.bridge-token` 里的令牌。桥接还会校验 `Host` 请求头，并拒绝来自网页的请求，因此浏览器里的网页无法驱动本机的 CLI，也无法关闭桥接。

插件只从三处读取 `.bridge-token`：

- profile 里的 `think-like-author/data/`；
- `bridgeScript` 所在的目录（设置了这一项时）；
- `~/.agents/`、`~/.claude/`、`~/.codex/` 下 `skills/think-like-author/zotero-plugin/bridge/`。

`/health` 报告的令牌路径只决定先试这几个文件中的哪一个，所以端口上的程序无法让插件读取别处的文件。

## 排错

| 现象 | 处理 |
|---|---|
| 提示没有找到 Node.js | 安装 Node.js，或设置 `nodePath` |
| 提示没有找到桥接脚本 | 重新安装 `.xpi`；开发时检查 `bridgeScript` |
| 提示某个 CLI 未安装 | 在下拉框换一个后端，或安装对应的 CLI 并在终端里登录 |
| 回复报错 | 错误原文显示在回复气泡和输入框下方。桥接日志见下方的调试输出 |
| 提示端口上运行着另一个版本的桥接 | 关闭之前打开的 `start-bridge` 窗口或重启 Zotero，再提问一次 |
| 17420 端口被其他程序占用 | 在配置编辑器里把 `bridgeUrl` 改成其他端口（如 `http://127.0.0.1:17421`），插件后台自启桥接会自动切到新端口 |

Zotero 的「帮助 → 调试输出记录」里，以 `[ThinkLikeAuthor]` 开头的行是插件和桥接的日志。
