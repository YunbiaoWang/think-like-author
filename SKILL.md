---
name: think-like-author
description: >-
  Reconstructs a paper's research decision chain in the author's first-person
  voice, with every move anchored to a section, table, or figure. Use when the
  user asks to read a paper in first person, reverse-engineer an author's
  research thinking or experimental design logic, train research taste, or run
  an interactive decision-fork sparring drill on a paper ("Mode 2", "sparring
  mode"). 中文触发词包括 "代入作者"、"第一人称读论文"、"第一人称拆解"、
  "训练科研思维"、"复盘作者实验设计思路"、"把论文变成作者视角"、"闯关模式"、
  "互动闯关"。
---

# Think like the author

A summary tells the reader what a paper found. This skill shows how the paper
was decided: which crack in prior work started it, what was cut from the scope,
which design alternative lost and why, and where the evidence stopped the
claim. The output is a first-person reconstruction in which every move carries
an anchor to the paper.

**Language & Voice.** Write the entire walkthrough, questions, and feedback
fluently in the user's language as a candid, living researcher talking through
how they built the paper — never as a stiff audit sheet interrupted by inline
brackets or untranslated foreign clauses. When the paper is in another language,
express every idea naturally in the user's language (keeping established
acronyms or model/dataset names only when standard). Put all section/table
anchors, verbatim original quotes, and inference tags into numbered superscript
footnotes (`¹`, `²`, `³`, ...) listed at the end of the response so the
first-person narrative stays completely unbroken.

## Step 1. Intake and mode

Identify the target paper: a PDF, extracted text, an arXiv ID or URL, or a
pasted draft. Read the full text, including method, results/evaluation,
discussion/limitations, and any appendix the main text leans on. Verify that you
actually have those core sections in context before auditing; if your tool
cannot fetch a URL, truncates a long PDF, or only an abstract is available, stop
and ask the user for the extracted text or pasted sections instead of
reconstructing from partial pages.

Select the mode:

- **Mode 1, First-Person Walkthrough (沉浸复盘模式).** The default. One
  structured pass through the author's full decision chain.
- **Mode 2, Decision-Fork Sparring (互动闯关模式).** A multi-turn drill in
  which the user makes the author's decisions before seeing them. Chosen when
  the user asks for sparring, a drill, a quiz, "Mode 2", or "闯关模式".

When the user names no mode, run Mode 1 and close the output with one line:
they can reply "Mode 2 / 闯关模式" to run this paper or the next one as a
sparring drill.

Done when: the full text is read.

## Step 2. Classify the paper and load one lens

Pick the type that describes the paper's main contribution, then read that
file. The lens supplies the audit targets and the Stage 3 questions for the
type.

| The paper's main contribution | Read |
|---|---|
| An empirical, human-factors, behavioral, HCI, or clinical experiment | `./references/empirical-experiments.md` |
| A system, ML model, algorithm, robot, or engineered pipeline | `./references/systems-algorithms.md` |
| A conceptual framework, taxonomy, position, survey, or review | `./references/conceptual-surveys.md` |

A hybrid paper (for example, a system evaluated with a user study) gets its
primary lens, plus the secondary lens when a full section of the paper depends
on it. Load only the lenses the paper uses.

Done when: the type is named and its lens file is read.

## Step 3. Audit the paper

Before writing any first-person prose, build an internal anchor table. Each row
holds the finding and its exact location in the paper.

| Anchor | What to extract |
|---|---|
| Dissatisfaction | What the paper says prior work gets wrong, misses, or assumes |
| Core question | The exact RQs or hypotheses, or the bottleneck the system targets |
| Non-chosen alternatives | Options the paper explicitly names and sets aside, or baselines/ablations it contrasts against (mark "not stated" if none) |
| Design parameters | The concrete choices: sample, conditions, architecture, objective, metrics, thresholds |
| Failures and surprises | Null or mixed results, metrics that disagree, ablations that hurt, anything the discussion has to explain |
| Stated limitations | What the paper concedes, and where |
| Future openings | What the paper leaves for the next study |

Add the lens-specific rows from the loaded reference file. A row the paper is
silent on gets the entry "not stated in the paper". When the source has no page
numbers, anchor to section headings.

Done when: every row has a location or a "not stated" entry. In Mode 1 the
table stays internal and feeds Step 5. In Mode 2 it also stays internal, since
showing it would spoil the forks: read `./references/sparring-protocol.md` now
and follow it in place of Steps 5 and 6.

## Step 4. Grounding rules for the first-person voice

These rules apply to every first-person sentence in both modes.

1. **Open with a one-line disclaimer.**
   English: `Note: "I" below is a text-grounded reconstruction of this paper's research logic, not the authors' own words.`
   Chinese: `说明：下文的"我"是依据论文文本重建的研究思路，并非作者原话。`
2. **Cite with clean superscript footnotes, not inline brackets.** Place a
   Unicode superscript number (`¹`, `²`, `³`, ..., `¹⁰`) at the end of each
   grounded claim, design choice, or exact figure so the first-person prose
   flows like a real human speaking. Collect all numbered entries in a
   **Sources & Notes (出处与原文核对)** section at the end of the output,
   giving exact locations (`Sec. X, p. Y`, `Table Y`, `Fig. Z`, `Limitations`).
   Numbers are copied from the paper exactly.
3. **Separate stated rationale from inferred rationale and counterfactuals.**
   A reason the paper states gets a plain footnote anchor. Any inferred *reason*
   is phrased candidly in prose (never overstated as fact) and marked
   `[Inferred from design]` (Chinese: `[按设计反推]`) in its footnote alongside
   the anchored design fact. Any analytical counterfactual the paper never
   mentions is framed neutrally in prose (never claiming the authors considered
   or rejected it) and marked `[Analyst counterfactual]` (Chinese:
   `[分析对照选项]`) in its footnote.
4. **The "I" speaks only about research logic:** problems, options,
   constraints, evidence, and their consequences. Biography, feelings, and
   scenes from the authors' lives are outside the paper, so they stay outside
   the reconstruction.
5. **Keep exact original quotes in the footnotes when languages differ.**
   Never splice raw foreign-language clauses into the first-person prose.
   Translate or paraphrase smoothly in the user's language, add a superscript
   number, and place the short verbatim original quote inside that footnote
   entry (for example, `¹ Sec. II.A, p. 2 — 原文："underplays an important conceptual shift"`) whenever exact wording carries weight (a key definition,
   scope boundary, or hedge). When the paper and user share the same language,
   short exact phrases may stay in quotation marks with a superscript anchor.

## Step 5. Write the four-stage arc (Mode 1)

Use these four headings, in the user's language. Each stage answers its
question with anchors from the Step 3 table.

**Stage 1: The Itch (念头怎么冒出来的).** The exact crack, contradiction, or
blind spot in prior work. Name which studies or systems had it and what they
could not explain or do.

**Stage 2: Carving the Scope (怎么把直觉捏成能打的命题).** How the hunch became
sharp RQs, hypotheses, or an architecture, and which tempting piece of scope
was cut to keep causal or engineering clarity.

**Stage 3: The Hard Design Tradeoffs (最见功力的几个取舍).** Up to four
supported decisions in the form "I chose X over Y because Z", worked through
the loaded lens. Compare against an alternative the paper actually states, or
clearly label your own `[Analyst counterfactual]`. Name what each choice cost.

**Stage 4: The Verdict, Near-Misses and Next Seeds (收官、险棋与留给下一篇的坑).**
Where the data or evaluation surprised or constrained the claim, the weaknesses
the paper concedes, and what the next paper should take on.

Done when: every stage is written, every design choice in Stage 3 names its cost
and distinguishes paper-stated alternatives from labeled counterfactuals, and
every claim traces to a row of the anchor table.

## Step 6. Close with the transferable checklist and Sources & Notes (Mode 1)

End the narrative with **Transferable Research-Taste Checklist (可抄作业的科研思维清单)**:
three to five habits distilled from this paper. Each item has three parts:

- the habit, phrased as an action the reader can take in their own next study;
- the place this paper shows it (via superscript number or brief section ref);
- the situation in which to reuse it.

A habit that would read the same for any paper is too generic. Replace it with
one that this paper's design demonstrates.

Right after the checklist, close with **Sources & Notes (出处与原文核对)**:
the ordered list of every superscript footnote (`¹`, `²`, `³`, ...) used above,
showing its exact paper location, any `[Inferred from design]` / `[按设计反推]`
or `[Analyst counterfactual]` / `[分析对照选项]` tag, and short verbatim
original quotes where wording matters.

## Final check before sending

- The disclaimer is the first line.
- Every major choice, exact figure, inferred reason, and counterfactual has a
  matching superscript number (`¹`, `²`, `³`, ...) resolved in **Sources & Notes
  (出处与原文核对)** at the end — no bracketed citation clutter breaking the
  first-person flow.
- Each number matches the paper.
- The prose reads like a living human speaking fluently in the user's language,
  with no raw foreign-language clauses spliced inline (verbatim original quotes
  live inside the end footnotes).
- Mode 1 ends with the checklist, the Sources & Notes block, and (when the user
  named no mode) the one-line Mode 2 invitation.
