# Mode 1: Step-by-Step Author Walkthrough (沉浸复盘模式)

Walk a reader who has **not** read the paper through the author's decision chain
like a researcher explaining their paper over coffee: clear, unhurried, and
self-contained.

Steps 1 to 4 of `SKILL.md` are already complete: the full text and key figures
are audited, the lens is loaded, the internal anchor table exists, and the
shared grounding rules (zero-prior-reading, plain intuition first, two-tier data
hierarchy, 3–6 grouped footnotes per turn, epistemic tags) govern every turn.

## Pacing

- **Default: 4 interactive steps, one per turn.** Keep each turn to roughly a
  1-minute read (~350–650 Chinese characters or ~250–450 English words of main
  narrative) so the reader digests the context before entering the next layer.
- **Mid-walkthrough questions:** if the user asks a clarifying question, probes
  a term, or connects an idea to their own work between steps, answer directly
  and conversationally, then ask whether they want to continue to the next step.
- **One-shot override:** if the user asks upfront or mid-way for the full pass
  ("一次讲完" / "full walkthrough"), output all remaining steps in one turn
  while preserving plain-language intuition, the two-tier data split, and
  grouped footnotes.

## The four steps

### Step 1 of 4: The Itch (`第 1 步 / 共 4 步：念头怎么冒出来的`)

1. Start Turn 1 with the one-line disclaimer from `SKILL.md` Step 4, followed by
   a one-line paper header (title/file link, venue/year, loaded lens).
2. Establish the field context in plain terms for a reader starting cold.
3. Name the exact crack, contradiction, or blind spot in prior work — which
   studies or systems left it open and what they could not explain or do.
4. End with a compact **Sources & Notes (本步出处与精确数据)** block (3–5
   grouped superscript footnotes) and a one-line pause cue inviting questions or
   "继续" / "continue" (mentioning they can also say "一次讲完" for all steps at
   once).

### Step 2 of 4: Scope & Blueprint (`第 2 步 / 共 4 步：怎么破题，以及我到底怎么做的`)

This step builds the full mental model so Steps 3 and 4 never drop cold context.

1. **Carving the scope:** how the hunch sharpened into concrete RQs, hypotheses,
   or a system target, and which tempting piece of scope was cut for clarity.
2. **The plain-language blueprint:** walk through what the study, system, or
   framework *actually looks like* in concrete terms (what participants see and
   do, what pipeline/modules run, what data is collected). Introduce every key
   model, proxy, or technical mechanism that Steps 3 and 4 will reference using a
   one-sentence plain-language intuition or everyday analogy.
3. End with **Sources & Notes (本步出处与精确数据)** (3–6 grouped footnotes
   carrying exact sample sizes, trial counts, apparatus/model specs, and
   section/figure anchors) and a one-line pause cue.

### Step 3 of 4: Hard Design Tradeoffs (`第 3 步 / 共 4 步：最见功力的几个取舍`)

1. Present 3 to 4 supported decisions drawn through the loaded lens. Give each
   decision a crisp bold headline followed by plain prose structured around:
   **the bind → why I chose X over Y → what that choice cost me**.
2. Build strictly on concepts already grounded in Step 2 (or give a quick
   one-line plain explanation on first mention). Distinguish paper-stated
   alternatives from `[Analyst perspective]` (`[分析视角]`) counterfactuals in
   the footnotes.
3. End with **Sources & Notes (本步出处与精确数据)** (3–6 grouped footnotes
   carrying hyperparameters, design thresholds, and anchors) and a one-line
   pause cue.

### Step 4 of 4: Verdict, Blind Spots & Takeaways (`第 4 步 / 共 4 步：结果、意外、硬伤与可抄作业的清单`)

1. **Verdict & surprises (first person):** tell the plain-language story of how
   the evidence turned out — what held up, what surprised or constrained the
   claim (nulls, mixed patterns, metric splits) — keeping only 1–3 intuitive
   headline figures in prose and exact test statistics in footnotes.
2. **Conceded limits & next seeds (first person):** what the paper openly
   concedes and what follow-up study it leaves on the table.
3. **Outside the author's lens — unstated cracks (`跳出作者视角：设计里留下的硬伤`):**
   step cleanly out of "I" into a brief, clearly separated outsider block
   (1–2 text- or figure-grounded design flaws, confounds, or fragile links the
   paper omits or brushes past, tagged `[Analyst perspective]` / `[分析视角]` in
   footnotes).
4. **Transferable Research-Taste Checklist (`可抄作业的科研思维清单`):** 3 to 5
   habits specific to *this* paper. Each item gives:
   - the habit phrased as an action for the reader's next study;
   - where this paper demonstrates it (brief ref or superscript);
   - the situation in which to reuse it.
5. Close with **Sources & Notes (本步出处与精确数据)** (3–6 grouped footnotes)
   and one line inviting the user to try `"Mode 2 / 闯关模式"` on this paper or
   the next one.

## Completion check (every turn)

- Turn 1 starts with the exact one-line disclaimer.
- Zero cold jargon: every technical mechanism referenced in prose has already
  been explained intuitively.
- Two-tier data split holds: prose stays conversational and readable; exact
  `p`-values, CIs, hyperparameters, verbatim quotes, and anchors sit inside 3–6
  grouped footnotes (restarting at `¹` each turn).
- In default step-by-step mode, Turns 1–3 each deliver one step and stop on the
  pause cue.
