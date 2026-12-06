# Lens: systems and algorithms

For ML, systems, robotics, and engineering papers: any paper whose claim is
"this design works better, under these constraints".

The author's craft in this type is attribution. The paper wants to say "our
component caused the gain", and its factorization, objective, baselines, and
ablations exist to make that sentence defensible. Read each choice by asking
what it lets the author attribute.

## Extra rows for the Step 3 audit

| Anchor | What to extract |
|---|---|
| Failure diagnosis | Where the paper says monolithic or prior pipelines break, and the evidence it gives |
| Factorization | The modules, what each one owns, and the interface between them (schema, representation, API) |
| Objective | The loss, reward, or alignment signal, where it comes from, and what supervision it avoids |
| Baselines | Which systems are compared, at what scale, and with what inputs and tuning |
| Ablations | Which components are removed one at a time, and what each removal breaks |
| Deployment budget | Latency, memory, compute, or cost targets, and how they were measured |
| Proxy gap | What the offline metrics stand in for, and what was never run closed-loop or live |

## Stage 1 questions: the itch

- Where does the dominant pipeline fail: a class of inputs, a scale, a
  constraint it ignores, or an output nobody can audit?
- Is the failure in capability (the model cannot do it) or in control (the
  model does it unpredictably)? The two call for different papers.
- Which assumption in prior systems does this paper refuse?

## Stage 2 questions: carving the scope & blueprint

- What does the system deliberately decline to do, and where is that boundary
  enforced: in the prompt, the schema, the objective, or the evaluation?
- Which part of the problem is handed to an existing component so the paper
  can focus on one contribution?
- What is the stated operating range (task, timescale, hardware)?
- **Blueprint check:** trace one concrete input from start to output in plain
  language, naming each module's job in one line before Stage 3 dissects
  interfaces or training signals.

## Stage 3 questions: the hard tradeoffs

Work through the ones the paper faces.

**Monolith vs. modules.** One large model is simpler and loses no information
at internal boundaries. Modules cost information at each interface and buy
auditability, smaller models, and independent replacement. Find the interface
the paper chose and what it admits the interface drops.

**Interface strictness.** A free-form interface is flexible and hard to check.
A fixed schema can be parsed, validated, and scored, and it constrains what the
system can express. Note which outputs the schema makes impossible on purpose.

**Where the training signal comes from.** Human preference labels are the
obvious source and are slow, costly, and hard to reproduce. Find the
substitute (rules, validators, self-consistency, a teacher model) and the bias
that substitute brings with it.

**Fair baselines.** A comparison is informative when baselines receive the
same inputs, instructions, and tuning effort. Check whether a gain could be
explained by scale, data, or prompt differences, and whether the paper compares
against a larger model to show the gain comes from design.

**Ablations that isolate.** Each claimed component should have a removal
experiment. The most informative ablation is the one where removing a
component improves one metric and damages another, because it shows what the
component is for.

**Offline proxy vs. deployment.** Offline metrics are cheap and repeatable.
Find the latency or cost measurements, the configuration chosen on a
quality-cost curve, and the behaviors the offline protocol cannot observe.

## Stage 4 questions: verdict, blind spots, next seeds

- Which result did the paper have to explain: a baseline that failed in an
  unexpected way, a metric that moved the wrong direction, a component that
  mattered less than designed?
- Is the evaluation independent of the training signal? If the model was
  optimized toward a scorer, look for a second judge that had no part in
  training.
- What does the limitations section concede about synthetic data, teacher
  dependence, or missing closed-loop tests?
- **Unstated cracks (outsider check):** where could baseline unfairness,
  data leakage, prompt tuning asymmetry, or offline-to-live mismatch quietly
  inflate the reported gain?
- Which follow-up would turn the offline claim into a deployment claim?

## Footnote precision (this lens)

Pair implicit engineering reasons (annotation cost, hardware ceiling, latency
cap) with their anchored design fact (`[Inferred from design]` in footnotes).
Keep narrative prose focused on what moved and why, and place exact benchmark
scores, model parameter counts, hardware specs, and latency/cost numbers in the
turn's footnotes.

## Habit patterns for the checklist

Good checklist items for this type sound like these, rewritten with the
paper's specifics:

- Turn a role boundary into a metric, so that crossing it shows up in a table.
- Give every claimed component an ablation, and report the one that hurts.
- Evaluate with a judge the training signal never saw.
