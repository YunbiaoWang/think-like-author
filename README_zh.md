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
| 典型句子 | "作者提出了 X，效果优于基线。" | "我选 X 没选更顺手的 Y，原因是 Z `[Sec. 3.4]`，代价是 W。" |
| 被放弃的方案 | 不提 | 列出论文明确对比过的替代方案；分析师补充的对照选项会单独标明 |
| 论文的短板 | 一句"存在局限" | 证据在哪里拦住了结论，下一篇该做什么 |
| 出处 | 不标来源的转述 | 标到章节、表、图、页码；反推出来的理由单独标注 |
| 你的角色 | 读者 | 模式一是读者，模式二是做决定的人 |
| 读完留下什么 | 一个结论 | 3 到 5 条能用到自己研究里的设计习惯 |

## 工作流程与两种模式

<p align="center">
  <img src="./assets/workflow_zh.png" alt="think-like-author 工作流程：全文读入、学科视角、模式一与模式二" width="100%" />
</p>

**模式一：沉浸复盘（默认）。** 一次走完四个阶段：

1. **念头怎么冒出来的。** 前人工作里的哪条裂缝、哪个矛盾，引出了这篇论文。
2. **怎么把直觉捏成能打的命题。** 模糊的想法怎样变成清晰的研究问题，中间砍掉了什么。
3. **最见功力的几个取舍。** 为什么选 X，没选那个更显而易见的 Y。
4. **收官、险棋与留给下一篇的坑。** 数据在哪里没给面子，哪些问题留给了后来人。

最后附一份"可抄作业的科研思维清单"：从这篇论文里提炼出来、能直接用到你下一项研究里的习惯。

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

第一人称很容易写着写着就开始编。这个 Skill 守五条规矩：

- 开头先声明一句：文中的"我"是依据论文文本重建的研究思路，并非作者原话。
- 先在论文里把证据点找齐，再动笔写流畅自然、像真人当面聊课题一样的第一人称叙述，不在行文里硬塞英文原句或满屏方括号。
- 每个关键选择、数字和原文引用都用右上角小标数字（`¹`、`²`、`³`）轻标，文末统一列出**出处与原文核对**（具体到章节、表、图、页码，必要时附上简短英文原文）。
- 论文明说的理由和从设计反推出来的理由分开标，后者在文末注脚标明 `[按设计反推]`。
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
SKILL.md                     主流程：读入、选视角、审计、取证规则、四阶段
references/                  每类论文一套视角，外加模式二的回合规则
examples/                    基于开放获取论文的完整示例
assets/                      README 中英文可视化图示
```

## 许可

MIT，见 [LICENSE](./LICENSE)。

示例讨论的论文是 Wang et al. (2026)，*Communications in Transportation Research* 6(3): 9640038，https://doi.org/10.26599/COMMTR.2026.9640038，以 CC BY 4.0 开放获取发表。
