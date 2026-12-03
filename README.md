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
| Typical sentence | "The authors propose X, which outperforms baselines." | "I chose X over the obvious Y because Z `[Sec. 3.4]`, and it cost me W." |
| Rejected alternatives | Absent | Paper-stated alternatives, plus clearly labeled counterfactuals where useful |
| Weak spots | One line of "limitations" | Where the evidence stopped the claim, and what the next paper should do |
| Sourcing | Unmarked paraphrase | Section, table, figure, and page anchors; inferred reasons are labeled |
| Your role | Reader | Reader in Mode 1, decision-maker in Mode 2 |
| What you keep | The conclusion | 3 to 5 design habits you can reuse |

## How it works & two modes

<p align="center">
  <img src="./assets/workflow_en.png" alt="think-like-author workflow: intake, discipline lens, Mode 1 walkthrough, Mode 2 sparring" width="100%" />
</p>

**Mode 1: First-Person Walkthrough (default).** One pass through four stages:

1. **The Itch.** The crack or contradiction in prior work that started the paper.
2. **Carving the Scope.** How a hunch became sharp questions, and what was cut.
3. **The Hard Design Tradeoffs.** Why choice X beat the obvious alternative Y.
4. **The Verdict, Near-Misses and Next Seeds.** Where the data pushed back, and what is left for the next paper.

It closes with a Transferable Research-Taste Checklist: habits from this paper
that apply to your own next study.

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
five rules:

- The output opens with a one-line note: "I" is a reconstruction of the
  paper's research logic from its text, not the authors' own words.
- The agent audits the paper for anchors before it writes any first-person
  prose, then writes fluently in the user's language without breaking the
  narrative with inline citation brackets or raw foreign-language quotes.
- Every major choice, exact figure, and key verbatim phrase carries a clean
  superscript number (`¹`, `²`, `³`), resolved in a **Sources & Notes** block
  at the end (with exact `Sec. / Table / p.` anchors and original quotes when
  wording matters).
- Reasons the paper states are separated from reasons reconstructed from the
  design, which are tagged `[Inferred from design]` in the footnotes.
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
SKILL.md                     workflow: intake, lens, audit, grounding rules, four stages
references/                  one lens per paper type, plus the Mode 2 protocol
examples/                    worked example on an open-access paper
assets/                      README overview visuals (English and Chinese)
```

## License

MIT. See [LICENSE](./LICENSE).

The example discusses Wang et al. (2026), *Communications in Transportation
Research* 6(3): 9640038, https://doi.org/10.26599/COMMTR.2026.9640038,
published open access under CC BY 4.0.
