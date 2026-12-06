<p align="center">
  <img src="./assets/hero_zh.png" alt="think-like-author — 把论文读成作者的决策链" width="100%" />
</p>

<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/Docs-English-1D1D1F?style=flat-square" alt="English Docs" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/协议-MIT%20开源免费-0071E3?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/适配-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20Cursor-7C4DFF?style=flat-square" alt="Supported tools" />
  <img src="https://img.shields.io/badge/形态-纯%20Markdown%20Skill-515154?style=flat-square" alt="Pure Markdown Skill" />
</p>

# think-like-author

**现在的 AI 文献总结，看了像是没看。**

五条整整齐齐的要点，你边看边点头，然后关掉页面。十分钟后，结论你还背得出来，可作者当初是怎么想到这个问题的、实验为什么长成这样，你一点头绪都没有。等轮到自己想 idea、设计实验，脑子还是空的。

`think-like-author` 是一个 Agent Skill，它换一个方向读论文：用第一人称把作者的决策链重建出来（前人的工作哪里让我不舒服，我砍掉了什么，哪个看起来理所当然的方案被我否了、为什么），并且每一步都标出论文里的章节、表格或图，方便你回去核对。

## 普通 AI 总结 vs. think-like-author

| | 普通 AI 总结 | `think-like-author` |
|---|---|---|
| 输出的单位 | 结论 | 决策 |
| 典型句子 | "作者提出了 X，效果优于基线。" | "我选 X 没选更顺手的 Y，原因是 Z¹，代价是 W。" |
| 阅读门槛 | 满屏公式和数据，看完心里没底 | 零原文前提：先用大白话铺平实验和概念，精确数据沉进脚注 |
| 被放弃的方案 | 不提 | 列出论文对比过的替代方案，外加明确标注的 `[分析视角]` 对照选项 |
| 论文的短板 | 一句"存在局限" | 证据在哪里拦住了结论、局外视角发现的隐蔽硬伤，以及下一篇该做什么 |
| 出处 | 不标来源的转述 | 全文 + 关键图表双核查，每步收敛为 3–6 条合并脚注；反推理由单独标注 |
| 你的角色 | 被动扫读 | 模式一分步听聊、随时追问；模式二亲自做决定 |
| 读完留下什么 | 一个结论 | 3 到 5 条能用到自己研究里的设计习惯 |

## 工作流程与两种模式

<p align="center">
  <img src="./assets/workflow_zh.png" alt="think-like-author 工作流程：全文读入、学科视角、模式一与模式二" width="100%" />
</p>

**模式一：分步沉浸复盘（默认）。** 像作者坐在对面聊天一样，分四步慢慢走完，每步大约 1 分钟阅读量，随时可以打断追问术语或挂钩自己的课题（想一口气看完也可以直接说“一次讲完”）：

1. **念头怎么冒出来的。** 前人工作里的哪条裂缝、哪个矛盾，引出了这篇论文。
2. **怎么破题，以及我到底怎么做的。** 模糊的想法怎样变成清晰的研究问题、砍掉了什么，并先用大白话把整套实验流程或系统骨架铺平，给后面会用到的核心模型与指标打好直觉底子。
3. **最见功力的几个取舍。** 为什么选 X，没选那个更显而易见的 Y，以及为此付出了什么代价。
4. **结果、意外、硬伤与可抄作业清单。** 数据在哪里没给面子、作者自己承认了什么局限，再短暂跳出第一人称给出 `[分析视角]` 的局外硬伤诊断，最后提炼 3 到 5 条能直接复用到你下一项研究里的科研思维习惯。

**模式二：互动闯关。** 依然保持第一人称“我”与你平视对话：读到论文里核心的设计决定时，“我”会停下来把当时面对的限制条件摆给你，问换你站在我的位置会怎么选。你答完，“我”再说出自己最后走的路线与出处，并客观对比咱俩的方案：思路在哪里一致、你那条路线换来了什么又会缺少什么约束、而我这条路本身付出了什么代价（不把论文当标准答案去评判你）。一篇论文三到四个核心决定，结束时给一份复盘，总结你最强的直觉和容易忽略的权衡维度。

模式二直接练判断力：你得先押上自己的选择，才能看到论文的。

<p align="center">
  <img src="./assets/mode2_preview_zh.png" alt="模式二互动闯关实测回合预览" width="100%" />
</p>

## 支持的论文类型

Skill 会先判断论文类型，加载对应的主分析视角（混合型论文在必要时再补充第二视角），问的问题才对路：

| 论文类型 | 重点看什么 |
|---|---|
| 实证实验（人因、行为、HCI、临床） | 操纵里的混淆因素、被试间还是被试内、操纵检验、主结果不显著时怎么办 |
| 系统与机器学习（算法、机器人、工程） | 旧方案在哪里失效、模块边界怎么划、训练信号从哪来、基线和消融是否公平、离线指标和真实部署的差距 |
| 概念框架与综述（框架、分类法、立场论文、综述） | 新维度是否独立于旧维度、定义够不够锋利、文献边界是否透明、研究议程能不能被证伪 |

## 有据重建，不写同人文

第一人称很容易写着写着就开始编。这个 Skill 守六条规矩：

- 开头先声明一句：文中的"我"是依据论文文本重建的研究思路，并非作者原话。
- 动笔前先通读**全文并核查关键图表**（实验范式图、系统架构图与核心结果图），把正文漏写、藏在图里的统计值和设计细节一并抓住。
- **零原文前提 + 先人话后术语**：默认读者没打开原文，任何核心模型、生理或统计指标出场前先用一句大白话讲清直觉，行文流畅自然，不在正文里塞满英文原句或方括号。
- **双层数据分流（正文讲逻辑，脚注存精数）**：正文只留 1–3 个撑起画面感的大数字，精确的 `p` 值、置信区间、超参数、原文短句和章节页码统一收进每步底部的 **3–6 条合并脚注**（`¹`、`²`、`³`），读起来轻松又随时可查。
- **严谨区分认识边界**：论文明说的理由直接锚定原文；从设计反推的理由标明 `[按设计反推]`；跳出论文补充的对照方案或局外硬伤单独标明 `[分析视角]`。
- "我"只谈研究逻辑：问题、选项、约束、证据。

出处是给你核对用的。哪句话对你重要，就翻开论文对应的位置看一眼。

## 它不做什么（诚实边界）

- 不负责检索文献库或绕过付费墙下论文；请把你已经拿到的 PDF、arXiv 链接或正文交给它。
- 不能还原论文没写出来的实验室私下故事；超出原文明确表述、按设计反推的理由一律单独打标。
- 不是 10 秒扫完的速览工具；它专为你想真正吃透研究设计、模仿思考路径的精读论文准备。

## 安装

Skill 是一个 Markdown 文件夹，放到你的 Agent 读取 skills 的目录即可。

**Claude Code**

```bash
# 个人级（所有项目可用）
git clone https://github.com/YunbiaoWang/think-like-author ~/.claude/skills/think-like-author

# 或项目级
git clone https://github.com/YunbiaoWang/think-like-author .claude/skills/think-like-author
```

**Codex**

```bash
# 个人级（所有项目可用）
git clone https://github.com/YunbiaoWang/think-like-author ~/.agents/skills/think-like-author

# 或项目级
git clone https://github.com/YunbiaoWang/think-like-author .agents/skills/think-like-author
```

**Antigravity**

```bash
# 全局目录（跨工具通用）
git clone https://github.com/YunbiaoWang/think-like-author ~/.agents/skills/think-like-author

# 或当前工作区目录
git clone https://github.com/YunbiaoWang/think-like-author .agents/skills/think-like-author
```

**Cursor**（及其他读取 `.agents/skills/` 的工具）

将本目录复制到工作区的 `.agents/skills/think-like-author`（或对应工具配置的 skills 目录）。Skill 运行只需要 `SKILL.md` 和 `references/`。

**不安装，直接用。** 在 Agent 的工作区里打开这个文件夹，然后说：

```text
读一下 think-like-author/SKILL.md，按它的流程处理这篇论文：<PDF 路径、arXiv 链接或粘贴的正文>
```

### Zotero 插件（Zotero 7–10，可选）

如果你想直接在 Zotero 文献面板或 PDF 阅读器右侧栏里调用本机 **Claude Code / Antigravity (`agy`) / Codex** CLI 拆解当前论文，并把复盘灵活存为 Zotero 子笔记（仅需本机装有 Node.js 18+ 且至少登录了一个上述 CLI）：

1. 直接下载 [`think-like-author-zotero.xpi`](https://raw.githubusercontent.com/YunbiaoWang/think-like-author/main/zotero-plugin/dist/think-like-author-zotero.xpi)——**无需 `git clone`**（`.xpi` 已自包含界面、本地桥接脚本与 `think-like-author` skill）。
2. 打开 Zotero，进入 **工具 → 插件**，点右上角齿轮 → **从文件安装插件...**，选中刚才下载的 `.xpi`。
3. 选中任意论文（或打开其 PDF），点右侧边栏的 **Think Like Author** 图标（或右键文献 → `Think Like Author`）即可开始 **分步复盘 (Mode 1)**、**决策闯关 (Mode 2)** 或自由提问；本地桥接会在后台自动启动，后续在 Zotero 内自动更新插件时，界面、桥接和 skill 会通过 `update.json`（带 SHA-256 校验）一并热更新。
4. **可调对话区与灵活存笔记**：可拖动底部手柄或点击「加高」自由调整对话区高度；支持 **AI 按需提炼的「推荐笔记」卡片**（不污染原对话、自由勾选保存）、单条回复、**划选文字（支持选中后直接右键存入）**、勾选多条消息或整段对话，自由新建或追加到论文已有 Zotero 子笔记。

更多存储路径、配置项、本地访问控制与二次打包方式（`node zotero-plugin/build.mjs`）见 [`zotero-plugin/README.md`](./zotero-plugin/README.md)。

## 使用

```text
用第一人称拆解这篇论文：paper.pdf
```

```text
代入作者，复盘这篇论文的实验设计思路：https://arxiv.org/abs/XXXX.XXXXX
```

```text
闯关模式，读这篇：paper.pdf
```

你用中文提问，它就用中文回答；用英文提问就用英文。

## 示例

[`examples/mild-walkthrough-excerpt.md`](./examples/mild-walkthrough-excerpt.md) 用同一篇开放获取论文（一个车载 LLM 智能体）演示了三种读法：普通总结、模式一节选、模式二的一个完整回合。示例正文为英文，下面是模式一中一段的中文译文：

> **取舍一：我把“大模型不许碰方向盘和刹车”做成了一个可测量的指标。** 最省事的对照做法是在提示词里写一句“只给建议”¹。我直接把这条边界写进了输出语言本身，任何明确的油门、刹车、转向指令都会让整条输出作废²，并给它配了一个指标……哪怕用清洗过、符合格式的参考策略做完监督微调，mixed 数据集上仍有 10.06% 和 11.77% 的越界，加上完整 ECPO 目标后才降到 0.92% 和 0.98%³。
>
> *出处核对：`¹ [分析对照选项]` · `² Sec. 3.4, p. 6` · `³ Table 6, p. 12`*

## 仓库结构

```text
SKILL.md                     入口流程：全文与图表读入、选视角、审计、共享铁律、模式路由
references/                  三类论文分析视角，外加模式一（分步复盘）与模式二（互动闯关）协议
zotero-plugin/               Zotero 7–10 侧边栏插件（含 .xpi 安装包）与零依赖本地 CLI 桥接服务
examples/                    基于开放获取论文的完整示例
assets/                      README 中英文可视化图示
```

## 许可

MIT，见 [LICENSE](./LICENSE)。

示例讨论的论文是 Wang et al. (2026)，*Communications in Transportation Research* 6(3): 9640038，https://doi.org/10.26599/COMMTR.2026.9640038，以 CC BY 4.0 开放获取发表。
