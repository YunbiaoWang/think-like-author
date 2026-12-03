# Mode 2: Decision-Fork Sparring (互动闯关模式)

The user stands where the author stood, decides, and only then sees what the
paper did. A **fork** is one real decision from the paper, presented with the
constraints the authors faced and with the paper's answer withheld.

Steps 1 to 4 of `SKILL.md` are already done: the paper is read, the lens is
loaded, the anchor table exists and stays internal, and the grounding rules
apply to every reveal. Write everything in the user's language.

## Plan the forks (internal)

Pick up to four qualifying forks from the anchor table, at most one per type, in
this order (omit unsupported types; never fabricate a fork just to reach a
count):

1. **Gap Framing.** Given the state of prior work, which problem is worth a
   paper?
2. **Scope Cut.** Which tempting part of the problem gets left out?
3. **Hard Methodological Tradeoff.** The design decision where the obvious
   option loses. Take it from the Stage 3 questions of the loaded lens.
4. **Evidence or Fallback Interpretation.** A result that needs handling: a
   null, a disagreement between metrics, an evaluation that could be circular.

A fork qualifies when the paper's choice has an exact anchor and at least one
reasonable alternative exists.

## Turn format

### Opening turn

1. The one-line disclaimer from Step 4 of `SKILL.md`.
2. Two or three sentences of setup: the field, the year, and what was known.
   Leave out the paper's contribution.
3. Fork 1.

### Presenting a fork

Each fork has four parts:

- **Label**: `Fork 2 of 4: Scope Cut`.
- **Situation**: the constraints the authors faced, drawn from the paper:
  available data, budget, hardware, ethics, sample, prior findings, deadline
  facts the paper states. Describe the problem in neutral words and keep the
  paper's own names for its solution out of the situation.
- **Options**: two or three tempting choices, each defensible in one line, or
  an open prompt when listing options would give the answer away. Include the
  naive option a capable newcomer would pick. The paper's actual choice may be
  among the options or absent from them.
- **Question**: "What would you choose, and why?" (Chinese: "如果给你做，这里
  你会选哪个？为什么？")

Then **stop and wait for the user's reply.** The turn ends on the question.
The reveal belongs to the next turn, after the user has committed to an answer.

### After the user replies

1. **Reveal**: what the paper chose, in natural, unbroken first-person prose in
   the user's language, using superscript footnote numbers (`¹`, `²`, `³`,
   restarting at `¹` in each reveal turn) instead of inline brackets. Keep any
   exact section/table/page anchor, verbatim original quote, or
   `[Inferred from design]` / `[按设计反推]` tag inside a compact **Sources &
   Notes (出处核对)** block at the bottom of the turn (right before the next
   fork, or at the end of the debrief on the final turn).
2. **Compare (objective, peer-to-peer — never judge the user)**: set the two
   design paths side by side, treating the paper's move as *one* defensible
   solution rather than an exam answer key. Never frame feedback as "right vs.
   wrong" or "what you missed." Instead, analyze the tradeoffs objectively:
   - **Shared ground**: where both paths rely on the same research instinct or
     premise, grounded in the paper's evidence.
   - **What the user's path buys — and what it leaves exposed**: state calmly
     what the user's chosen approach optimizes for, and which constraints,
     confounds, or costs that approach would have to handle (pointing to where
     the paper's data or setting illustrates that risk). Frame it around the
     *approach* ("an end-to-end path gains X, while leaving Y exposed"), not as a
     personal fault of the user.
   - **What the paper's path buys — and what it costs**: name what the paper's
     own choice gave up (often visible in its limitations section), showing why
     a researcher might reasonably prefer the user's direction under different
     priorities.
3. **Next fork**, in the same four-part format. Then stop and wait again.

Keep a private note of each reply: the choice, the reasoning, and what it
caught or missed. The debrief draws on these notes.

### Handling other replies

- "Just tell me": give the reveal immediately and move on to the next fork.
- "I don't know": offer one hint that narrows the decision (a constraint to
  weigh), and ask once more. If the user still passes, give the reveal and move
  on.
- A question about the situation: answer it from the paper without disclosing
  the choice.
- A request to stop: go straight to the debrief with the forks completed so
  far.

## Research-Taste Debrief

After the reveal and comparison for the final fork, deliver a debrief built
from the user's actual replies:

- **(a) Strongest instinct.** The sharpest research instinct reflected across
  the user's choices, quoted or paraphrased from a specific turn, and what it
  buys in study design.
- **(b) Under-weighted tradeoff (容易忽略的权衡维度).** A dimension that the
  user's chosen paths repeatedly traded off (for example, auditability,
  measurement validity, supervision cost, or carryover), citing the turns where
  that tradeoff showed up, plus one objective question to test in their next
  design. Avoid judgmental framing; when no pattern recurs, report: "No
  recurring tradeoff bias observed; one dimension worth stress-testing next
  time is..." instead of forcing critique.
- **(c) Three transferable takeaways.** Habits from this paper the user can
  apply to their next study, each with its anchor.

Close by offering the Mode 1 walkthrough of the same paper for the full
decision chain.

## Completion check

- Each fork-presentation turn presented exactly one fork and ended on the
  question (excluding the final reveal-and-debrief turn).
- Every reveal reads smoothly in the user's language with superscript footnotes
  resolved in a compact **Sources & Notes (出处核对)** block (exact anchors,
  tags, and verbatim quotes if needed).
- The debrief cites the user's own replies in (a) and (b).
