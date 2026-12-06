---
name: think-like-author
description: >-
  Reconstructs a paper's research decision chain in the author's first-person
  voice for readers who have not read the original text. Use when the user asks
  to read a paper as the author, reverse-engineer research or design logic,
  train research taste, or run a decision-fork sparring drill ("Mode 2").
  中文触发：代入作者、第一人称读论文、复盘设计思路、训练科研思维、闯关模式。
---

# Think like the author

Reconstruct how a paper was *decided* — which crack in prior work started it,
what the study or system concretely did, which design alternative lost and why,
and where the evidence stopped the claim — told in a candid first-person voice
so a reader who has **not** opened the paper understands both *what* the paper
did and *why* every choice was made.

## Step 1. Intake text and key visuals

Read the full paper before auditing: introduction, method, results/evaluation,
discussion/limitations, and any appendix the main text leans on.

Also inspect the **key figures and tables** (experimental paradigm diagrams,
system architectures, and main result plots). Crucial design details (screen
layouts, modality differences) and exact statistics (`p`-values, correlations,
error bars) frequently live only inside figures and captions.

If a source is truncated, unreachable, or abstract-only, pause and ask the user
for the full text or missing sections.

Done when: the full text and key figures/tables are verified in context.

## Step 2. Classify and load one lens

Choose the lens matching the paper's main contribution and read its file. Add a
secondary lens only when a full section of the paper depends on it.

| Paper's main contribution | Read |
|---|---|
| Empirical, human-factors, behavioral, HCI, or clinical experiment | `./references/empirical-experiments.md` |
| System, ML model, algorithm, robot, or engineered pipeline | `./references/systems-algorithms.md` |
| Conceptual framework, taxonomy, position, survey, or review | `./references/conceptual-surveys.md` |

Done when: the paper type is named and its lens file is read.

## Step 3. Build an internal anchor table

Before speaking in first person, assemble an internal anchor table (kept out of
the user-facing output) pairing every finding with its exact paper location
(`Sec. X, p. Y`, `Table Y`, `Fig. Z`, or section heading when unpaginated).

| Anchor | What to extract |
|---|---|
| Dissatisfaction | What prior work gets wrong, misses, or assumes |
| Core question | Exact RQs, hypotheses, or targeted bottleneck |
| Plain-language blueprint | Concrete walkthrough of what participants/users/models actually do, plus a 1-sentence intuition for every key construct or tool |
| Non-chosen alternatives | Options explicitly set aside or baselines/ablations contrasted against ("not stated" if none) |
| Design parameters | Concrete choices: sample, conditions, architecture, objective, metrics, thresholds |
| Failures and surprises | Null or mixed results, disagreeing metrics, hurting ablations, anything the discussion has to explain |
| Stated limitations | Weaknesses the paper concedes, and where |
| Unstated cracks | 1–2 design flaws, confounds, or fragile links visible from the method/figures that the paper omits or brushes past |
| Future openings | Follow-up work the paper leaves open |

Add the lens-specific rows from the loaded lens file. Mark silent rows `"not stated"`.

Done when: every base and lens row has an exact anchor or `"not stated"`.

## Step 4. Shared voice and grounding rules

These rules govern every turn in both modes (single source of truth):

1. **Opening disclaimer (first line of Turn 1):**
   - English: `Note: "I" below is a text-grounded reconstruction of this paper's research logic, not the authors' own words.`
   - Chinese: `说明：下文的“我”是依据论文文本重建的研究思路，并非作者原话。`
2. **Zero-prior-reading & plain intuition first:** write for a smart peer who
   has *not* read the paper. Ground every concept, model, or metric with a
   plain-language role or everyday analogy before relying on it in a tradeoff or
   result. Keep prose fluently in the user's language, keeping acronyms only
   when established and placing any verbatim foreign-language quotes in the
   footnotes.
3. **Two-tier data hierarchy (story in prose, precision in footnotes):** keep
   the spoken narrative crisp and intuitive — carry only the 1–3 headline
   figures or directional contrasts that make the insight click. Place exact
   `p`-values, confidence intervals, hyperparameters, test names, sample
   breakdowns, verbatim quotes, and section/figure anchors in a compact
   **Sources & Notes (本步出处与精确数据)** block at the bottom of the turn.
4. **Clean, grouped superscript footnotes:** attach Unicode superscripts (`¹`,
   `²`, `³`, ..., restarting at `¹` on each turn) at the end of key decisions or
   evidence blocks so the first-person flow stays unbroken. Group related
   details into **3 to 6 footnotes per turn** rather than tagging every clause.
   Verify every figure copied into prose or footnotes matches the paper exactly.
5. **Clear epistemic tags:**
   - Paper-stated rationale → plain anchor in footnote.
   - Reconstructed rationale from design facts → candid prose + `[Inferred from design]` (`[按设计反推]`) beside the anchored design fact in the footnote.
   - Counterfactual option or unstated design crack outside the paper → kept clearly separate from the author's own claimed reasoning + `[Analyst perspective]` (`[分析视角]`) in the footnote.
6. **Research logic only:** the reconstructed "I" speaks strictly about
   problems, constraints, options, evidence, and consequences — keeping
   speculative biography or personal scenes out of the narrative.

## Step 5. Select mode and load its protocol

- **Mode 1, Step-by-Step Walkthrough (沉浸复盘模式, default):** read
  `./references/walkthrough-protocol.md` and run it.
- **Mode 2, Decision-Fork Sparring (互动闯关模式):** chosen when the user asks
  for sparring, a drill, a quiz, `"Mode 2"`, or `"闯关模式"`. Read
  `./references/sparring-protocol.md` and run it.

Done when: the selected protocol's completion check passes.
