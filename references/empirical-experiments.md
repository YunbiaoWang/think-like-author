# Lens: empirical experiments

For human-factors, behavioral, HCI, and clinical studies: any paper whose claim
rests on a comparison between conditions measured on people.

The author's craft in this type is isolation. The paper wants to say "A changed
B", and every design decision exists to remove another explanation for the
change. Read each choice by asking which rival explanation it removes.

## Extra rows for the Step 3 audit

| Anchor | What to extract |
|---|---|
| Paradox or criterion | The contradiction between prior findings, or the criterion prior work measured that this paper replaces |
| Operationalization | How each construct became a manipulation or a measure, including stimuli, wording, timing, and modality |
| Allocation | Between- or within-subject, group sizes, counterbalancing scheme, randomization unit |
| Checks | Manipulation checks, attention checks, exclusion rules, and when they were fixed (preregistration) |
| Primary vs. secondary outcomes | Which outcome carries the hypothesis and which ones support interpretation |
| Triangulation | Physiological, behavioral, self-report, and qualitative data, and what each was asked to show |

## Stage 1 questions: the itch

- Which two prior findings cannot both be true as stated, and what moderator
  would reconcile them?
- Did prior work measure the criterion that matters, or a convenient proxy
  (for example, a rating in place of the behavior it stands for)?
- Which condition did earlier designs leave out, so that their effect could
  belong to two different causes?

## Stage 2 questions: carving the scope & blueprint

- Which variables were left out of the manipulation and held constant, and
  what generality did that cost?
- Are the hypotheses directional and falsifiable? What result would have
  counted against them?
- Which population, task, or scenario was chosen, and does the paper note an
  easier one it passed over? (Mark unstated comparisons `[Analyst perspective]`.)
- **Blueprint check:** what did a participant literally sit down, see, and do from
  start to finish, and what plain analogy explains each physiological,
  behavioral, or cognitive-model measure before Stage 3 invokes it?

## Stage 3 questions: the hard tradeoffs

Work through the ones the paper faces.

**Operationalizing without confounds.** When conditions differ in message
content, they often also differ in length, timing, or modality. Find how the
paper equalized these (matched word counts, fixed onset times, same channel),
or note that it did not. A control condition reveals which confound the author
feared most.

**Between vs. within subjects.** Within-subject designs buy statistical power
and pay with carryover: learning, fatigue, and contamination once a participant
has seen the other condition. Between-subject designs pay in sample size and in
group differences. State which cost the paper accepted and how it limited the
damage (counterbalancing order, washout, a Latin square, baseline covariates).

**Manipulation checks.** A null result means little unless the manipulation
registered. Find the check, its result, and whether it could itself have cued
participants to the hypothesis.

**Choice of dependent measure.** Compare the measure the paper used with the
obvious alternative: behavior vs. self-report, a validated scale vs. a custom
item, a single trial vs. repeated trials. Ask what each would have missed.

**Realism vs. control.** Simulator, lab, online, and field settings trade
ecological validity against control and safety. Identify which threat the
paper's setting leaves open.

## Stage 4 questions: verdict, blind spots, next seeds

- Was the primary outcome null, mixed, or in the unexpected direction? Which
  secondary, physiological, or qualitative data did the paper use to interpret
  it, and was that analysis planned or exploratory?
- Where do measures disagree (for example, self-report shifts while behavior
  holds)? What does the paper conclude from the split?
- Which limitation would change the conclusion if it turned out to matter:
  sample, setting, novelty, or duration?
- **Unstated cracks (outsider check):** what confounds were bundled into one
  condition (modality + timing + interactivity), which manipulation check is
  missing, or where is a subgroup underpowered without being flagged?
- What experiment does the discussion effectively specify as the next one?

## Footnote precision (this lens)

Empirical papers often leave design rationale implicit; pair inferred reasons
with their anchored design fact (`[Inferred from design]` in footnotes). Keep
narrative prose focused on intuitive magnitudes and directions, and place exact
effect sizes, `p`-values, confidence intervals, sample splits, and exclusion
counts in the turn's footnotes.

## Habit patterns for the checklist

Good checklist items for this type sound like these, rewritten with the
paper's specifics:

- Equalize everything a condition changes besides the construct, and report
  how.
- Decide before data collection which measure would interpret a null primary
  outcome.
- Choose the allocation by naming the contamination you can least afford.
