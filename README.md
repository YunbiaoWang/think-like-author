<p align="center">
  <img src="./assets/hero_en.png" alt="think-like-author — Read papers as decisions, not summaries" width="100%" />
</p>

<p align="center">
  <a href="./README_zh.md"><img src="https://img.shields.io/badge/文档-中文说明-1D1D1F?style=flat-square" alt="中文说明" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-0071E3?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20Cursor-7C4DFF?style=flat-square" alt="Supported tools" />
  <img src="https://img.shields.io/badge/Format-Pure%20Markdown%20Skill-515154?style=flat-square" alt="Pure Markdown Skill" />
</p>

# think-like-author

**Most AI paper summaries feel productive and leave you empty-handed.**

You get five neat bullet points, nod along, close the tab. Ten minutes later
you can repeat what the paper found and you still have no idea how the author
came up with the problem or why the experiment looks the way it does. Then you
sit down to design your own study and the page is blank.

`think-like-author` is an agent skill that reads a paper the other way round.
It rebuilds the author's chain of decisions in first person (what bothered me
about prior work, what I cut, which obvious design I turned down and why) and
pins each move to a section, table, or figure so you can check it.

## Summary vs. think-like-author

| | Standard AI summary | `think-like-author` |
|---|---|---|
| Unit of output | Findings | Decisions |
| Typical sentence | "The authors propose X, which outperforms baselines." | "I chose X over the obvious Y because Z¹, and it cost me W." |
| Prior reading needed | Assumes you know the jargon or leaves you with stat soup | Self-contained plain-language blueprint first; exact stats stay in compact footnotes |
| Rejected alternatives | Absent | Paper-stated alternatives, plus clearly labeled `[Analyst perspective]` counterfactuals |
| Weak spots | One line of "limitations" | Where the evidence stopped the claim, unstated design cracks from method/figures, and next seeds |
| Sourcing | Unmarked paraphrase | Text + key figure/table anchors in 3–6 grouped footnotes per turn; inferred reasons labeled |
| Your role | Passive reader | Conversational listener (step-by-step) in Mode 1, decision-maker in Mode 2 |
| What you keep | The conclusion | 3 to 5 design habits you can reuse |

## How it works & two modes

<p align="center">
  <img src="./assets/workflow_en.png" alt="think-like-author workflow: intake, discipline lens, Mode 1 walkthrough, Mode 2 sparring" width="100%" />
</p>

**Mode 1: Step-by-Step Walkthrough (default).** Walks you through four bite-sized
steps — one turn per step so you can pause, ask about any concept, or connect
ideas to your own work (or say "full walkthrough" / "一次讲完" for a single pass):

1. **The Itch.** The crack or contradiction in prior work that started the paper.
2. **Carving the Scope & The Blueprint.** How a hunch became sharp questions, what was cut, and a plain-language walkthrough of what the study or system actually looks like (introducing every key tool or model intuitively before later tradeoffs use it).
3. **The Hard Design Tradeoffs.** Why choice X beat the obvious alternative Y, and what that choice cost.
4. **Verdict, Blind Spots & Takeaways.** Where the data pushed back, what the paper concedes, a brief `[Analyst perspective]` outsider check on unstated design cracks, and a Transferable Research-Taste Checklist of 3 to 5 reusable habits.

**Mode 2: Interactive Sparring.** The reconstructed author ("I") stays in
first-person peer conversation: pausing at key design choices, sharing the
constraints I faced, and asking which route you'd take in my shoes. After you
answer, I share what I chose instead (with citations) and weigh both routes
objectively: where we align, what your route gains or leaves exposed, and what
my own choice cost me. Three or four choices per paper, then a debrief on your
strongest instinct and any tradeoff dimension you tend to under-weight.

Mode 2 trains judgment directly: you commit to a design choice before you see
the paper's.

<p align="center">
  <img src="./assets/mode2_preview_en.png" alt="Mode 2 Decision-Fork Sparring real turn preview" width="100%" />
</p>

## Paper types

The skill classifies the paper and loads the matching lens (adding a secondary
lens only when a full section of a hybrid paper depends on it):

| Paper type | The lens looks at |
|---|---|
| Empirical experiments (human factors, behavioral, HCI, clinical) | Confounds in the manipulation, between- vs. within-subject design, manipulation checks, what to do with a null result |
| Systems and ML (algorithms, robotics, engineering) | Where prior pipelines fail, module boundaries, where the training signal comes from, fair baselines and ablations, offline metrics vs. deployment |
| Conceptual and surveys (frameworks, taxonomies, reviews) | Whether a new axis is independent of the old ones, sharp definitions, corpus boundaries, agenda items a study could falsify |

## Grounded reconstruction, not fan fiction

A first-person voice makes it easy to invent things. The skill works under
six rules:

- The output opens with a one-line note: "I" is a reconstruction of the
  paper's research logic from its text, not the authors' own words.
- The agent audits both the **full text and key figures/tables** before writing
  any first-person prose, catching visual design details and plot-only
  statistics.
- **Zero-prior-reading & plain intuition first:** every model, construct, or
  metric is introduced through its intuitive role before a tradeoff or result
  relies on it, written fluently in the user's language without inline citation
  clutter.
- **Two-tier data hierarchy:** the spoken narrative stays light and readable
  (1–3 headline figures only), while exact `p`-values, confidence intervals,
  hyperparameters, verbatim quotes, and `Sec. / Table / Fig. / p.` anchors live
  inside **3 to 6 grouped superscript footnotes** (`¹`, `²`, `³`) at the bottom
  of each turn.
- **Clear epistemic tags:** paper-stated rationale gets a plain anchor; reasons
  reconstructed from design choices are marked `[Inferred from design]`;
  counterfactuals and unstated cracks spotted from outside the paper are marked
  `[Analyst perspective]`.
- The "I" talks about research logic only: problems, options, constraints,
  evidence.

The anchors exist so that you can verify. When a claim matters to you, open
the paper at the cited place.

## What it doesn't do (non-goals)

- It does not search literature databases or fetch papers behind paywalls; bring
  the PDF, arXiv link, or text you already have.
- It cannot recover private lab stories or unpublished rationale missing from
  the manuscript—anything inferred beyond explicit prose is labeled.
- It is not a quick skim-summary tool; use it on the papers you actually want
  to study and learn research design from.

## Install

The skill is a folder of Markdown files. Put it where your agent looks for
skills.

**Claude Code**

```bash
# personal (all projects)
git clone https://github.com/YunbiaoWang/think-like-author ~/.claude/skills/think-like-author

# or project-level
git clone https://github.com/YunbiaoWang/think-like-author .claude/skills/think-like-author
```

**Codex**

```bash
# personal (all projects)
git clone https://github.com/YunbiaoWang/think-like-author ~/.agents/skills/think-like-author

# or project-level
git clone https://github.com/YunbiaoWang/think-like-author .agents/skills/think-like-author
```

**Antigravity**

```bash
# global (shared cross-agent skills directory)
git clone https://github.com/YunbiaoWang/think-like-author ~/.agents/skills/think-like-author

# or workspace-level
git clone https://github.com/YunbiaoWang/think-like-author .agents/skills/think-like-author
```

**Cursor** (and other tools reading `.agents/skills/`)

Copy the directory into your workspace `.agents/skills/think-like-author` (or
your tool's configured skills folder). The skill needs `SKILL.md` and
`references/`.

**Any agent, no install.** Open the folder in the agent's workspace and say:

```text
Read think-like-author/SKILL.md and follow it on this paper: <PDF path, arXiv link, or pasted text>
```

### Zotero Plugin (Zotero 7–10, optional)

Read papers and save walkthroughs as Zotero child notes directly inside Zotero's library pane and PDF reader sidebar using your local **Claude Code**, **Antigravity (`agy`)**, or **Codex** CLI (requires Node.js 18+ and at least one CLI logged in):

1. Download [`think-like-author-zotero.xpi`](https://raw.githubusercontent.com/YunbiaoWang/think-like-author/main/zotero-plugin/dist/think-like-author-zotero.xpi) — **no `git clone` required** (the `.xpi` bundles the UI, local bridge, and `think-like-author` skill together).
2. In Zotero, open **Tools → Plugins**, click the gear icon, choose **Install Plugin From File...**, and select the downloaded `.xpi`.
3. Select any paper (or open its PDF), click the **Think Like Author** icon in the right sidebar (or right-click the item → *Think Like Author*), and start **Mode 1**, **Mode 2**, or freeform Q&A. The local bridge starts automatically in the background, and future Zotero auto-updates upgrade the UI, bridge, and skill together (SHA-256 verified via `update.json`).
4. **Resizable chat & flexible note saving:** drag the bottom handle (or click **Expand**) to resize the chat pane, and save **AI-recommended note cards** (distilled on demand without touching the conversation), a single reply, **highlighted text (via right-click or button)**, checked messages, or the full conversation to a new or existing Zotero child note.

See [`zotero-plugin/README.md`](./zotero-plugin/README.md) for profile storage details, configuration options, security controls, and rebuilding from source (`node zotero-plugin/build.mjs`).

## Use

```text
Think like the author of this paper: paper.pdf
```

```text
Run think-like-author in Mode 2 on https://arxiv.org/abs/XXXX.XXXXX
```

```text
用第一人称拆解这篇论文：paper.pdf
```

The skill answers fluently in the language you write in.

## Example

[`examples/mild-walkthrough-excerpt.md`](./examples/mild-walkthrough-excerpt.md)
runs one open-access paper (an in-vehicle LLM agent) three ways: the standard
summary, a Mode 1 excerpt, and one full Mode 2 turn. A sample from Mode 1:

> **Tradeoff 1. I made "the LLM must not steer or brake" a measured
> quantity.** The obvious alternative here would be one line in the prompt
> telling the model to stay advisory¹. I put the boundary in the output
> language itself, where any explicit throttle, brake, or steering command
> invalidates the output², and I gave it a metric [...] Even after supervised
> fine-tuning on cleaned, schema-compliant references, 10.06% and 11.77% of
> outputs on mixed still crossed the boundary [...] Full ECPO brought that down
> to 0.92% and 0.98%³.
>
> *Sources & Notes: `¹ [Analyst counterfactual]` · `² Sec. 3.4, p. 6` · `³ Table 6, p. 12`*

## Repository layout

```text
SKILL.md                     entry workflow: text & figure intake, lens, audit, grounding rules, mode routing
references/                  three paper-type lenses, plus Mode 1 (walkthrough) and Mode 2 (sparring) protocols
zotero-plugin/               Zotero 7–10 sidebar plugin (.xpi) + zero-dependency local CLI bridge
examples/                    worked example on an open-access paper
assets/                      README overview visuals (English and Chinese)
```

## License

MIT. See [LICENSE](./LICENSE).

The example discusses Wang et al. (2026), *Communications in Transportation
Research* 6(3): 9640038, https://doi.org/10.26599/COMMTR.2026.9640038,
published open access under CC BY 4.0.
