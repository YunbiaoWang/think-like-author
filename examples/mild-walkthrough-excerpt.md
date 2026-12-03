# Example: one paper, three readings

**Paper.** Wang J, Wang Y, Jiao Y, et al. (2026). MILD: Mediator agentic system
with bidirectional perception and multi-layered alignment for human-vehicle
collaboration. *Communications in Transportation Research*, 6(3): 9640038.
https://doi.org/10.26599/COMMTR.2026.9640038. Open access under CC BY 4.0.

MILD is an in-vehicle LLM agent that reads the driver and the road together
and suggests high-level actions (warnings, assistance settings, cabin comfort).
The three readings below are of this same paper. Section, table, and page
anchors refer to the published PDF.

---

## 1. Before: the standard AI summary

> - MILD is an agentic system that mediates between the driver and the
>   automated driving system to improve human-vehicle collaboration.
> - It combines a perception agent for joint in-cabin and out-of-cabin
>   understanding with a lightweight strategy agent that generates explainable
>   action suggestions.
> - The authors propose ECPO, a policy optimization method that uses automatic
>   validators to align the agent with safety regulations and human values.
> - A RAG module injects traffic regulations, vehicle limits, and driver
>   preferences into the decision loop.
> - Experiments on three open datasets show MILD outperforms baselines in
>   perception accuracy and strategy quality.

Every bullet is correct. After reading them you still cannot say why the agent
is forbidden from steering, why there are two models, where the training signal
came from, or what the paper left untested. Those four answers are the paper.

---

## 2. After: Mode 1, First-Person Walkthrough (excerpt)

*Excerpt covering Stages 1 to 3, the opening of Stage 4, and the checklist.
Paper type: systems and algorithms.*

Note: "I" below is a text-grounded reconstruction of this paper's research
logic, not the authors' own words.

### Stage 1: The Itch

Two research lines were each solving half of a problem. Driving
personalization learned a static "style" from past behavior and could not
follow the driver's state within a trip `[Sec. 1, p. 2]`. Driver monitoring
watched the human and fired standardized alerts with little use of the traffic
context or of what the vehicle could do `[Sec. 1, p. 2]`. The paper illustrates
this with an L2 vehicle in "assertive" mode driving assertively in dense
traffic while the driver grows anxious, because nothing connects the two
`[Sec. 1, p. 2]`.

So the crack I saw was in the step after perception. In the paper's words,
systems "can increasingly 'see' the road and, to some extent, the driver but
lack a principled way to translate this joint understanding into auditable,
constraint-aware strategies" `[Sec. 1, p. 2]`. The related work sharpened it
into three gaps: LLM driving agents are vehicle-centric `[Sec. 2.1, p. 3]`,
cockpit agents have no unified schema linking traffic events to driver
responses `[Sec. 2.2, p. 3]`, and alignment methods treat safety as "a soft,
non-hierarchical objective" that is "largely non-auditable" `[Sec. 2.3, p. 3]`.

### Stage 2: Carving the Scope

The tempting version of this paper is an LLM that drives better because it
understands the driver. I cut that. The agent works in SAE L2 and produces
only high-level suggestions in three channels: driver-facing communication,
driving suggestions such as mode and following gap, and comfort or HMI
actuators `[Sec. 3.1, p. 4]`. The stated reason is direct: "To avoid
introducing new safety or liability issues, the agent in this work does not
issue low-level control commands" `[Sec. 3.1, p. 4]`.

That cut set the rest of the problem. The output became a structured policy in
a predefined language `[Eq. 2, Sec. 3.1, p. 4]`. The timescale became seconds:
perception runs on a 10 s window with a 2 s step, and the policy refreshes at
that rate `[Sec. 4.1, p. 8]`. Emergency stabilization and collision avoidance
stay with the underlying driving stack `[Sec. 4.6.2, p. 15]`. With low-level
control out of scope `[Sec. 3.1, p. 4]`, an offline evaluation on datasets
became a defensible starting point `[Inferred from design, Sec. 3.1, p. 4]`,
though Section 6 notes what that evaluation cannot see.

### Stage 3: The Hard Design Tradeoffs

**Tradeoff 1. I made "the LLM must not steer or brake" a measured quantity.**
The obvious move `[Analyst counterfactual]` is one line in the prompt telling the
model to stay advisory. I put the boundary in the output language, where any
explicit throttle, brake, or steering command invalidates the output
`[Sec. 3.4, p. 6]`, and I gave it a metric, LowCtrl%, the share of
syntactically schema-valid policies containing such a command
`[Sec. 4.3, pp. 9-10]`. (Note that a policy can pass structural JSON parsing and
still carry a forbidden control token, which is why LowCtrl% is tracked
separately from Valid% `[Sec. 4.3, p. 10]`.) The cost is rigid output syntax:
smaller or zero-shot models often fail schema validation altogether (e.g.,
zero-shot GPT-5 hits only 61.35% Valid% on mixed and 55.25% on AIDE
`[Table 6, p. 12]`).

The metric earned its place. Zero-shot LLaMA crossed the boundary in 13.15% of
schema-valid policies on mixed and 12.18% on AIDE. Supervised fine-tuning on
cleaned, schema-compliant references `[Sec. 3.1, pp. 4-5]` still left 10.06%
and 11.77% on mixed and 8.21% and 8.04% on AIDE. Full ECPO reduced LowCtrl% to
0.92% and 0.98% on mixed and 1.03% and 0.35% on AIDE `[Table 6, p. 12]`. Had I
trusted the instruction and the clean training data, roughly one in ten
schema-valid SFT outputs would have contained an impermissible low-level
control command.

**Tradeoff 2. I split a 7-8B multimodal perception agent from a 3-4B text-only
strategy agent.** One multimodal model that sees video and writes the policy
is simpler and loses nothing at an internal boundary. I chose two: a
perception agent built on 7-8B video-language models and a strategy agent
built on Qwen3 4B or Llama3.2 3B that reads only text `[Sec. 4.1, p. 8]`. The
paper states three reasons: a multimodal strategy model would be larger, it
would be slower, and it could disagree with the perception outputs the driving
system already uses `[Sec. 5, p. 17]`.

The cost is information. The interface between the agents is a fixed
structure of driver labels, scene labels, and a three-stage summary (Initial,
Transition, Final) `[Sec. 3.3.1, p. 5]`, and I describe it as "intentionally
compact rather than lossless" `[Sec. 5, p. 17]`. Two results test that
interface. The strategy agent uses both halves of the summary: masking the
in-cabin half in driver-critical scenes drops rated adequacy from 4.52 to
2.85, and in interaction-critical scenes either half alone scores HAS 78.50 or
77.90 against 91.80 for both `[Table 8, p. 14]`. And swapping predicted perception for ground truth barely moves LowCtrl% (0.98 to
0.99, Qwen on mixed) and lifts HazF1 from 64.55 to 65.38 `[Table 11, p. 15]`:
perception quality buys grounding, and the role boundary holds without it.

**Tradeoff 3. I built the training signal from a deterministic four-tier
validator.** The standard route to an aligned policy model is human preference
data, as in RLHF, or DPO with preference pairs supplied from outside
`[Sec. 2.3, p. 3]`. I had two objections. Evaluations of cockpit mediators by
user study or expert rating "are difficult to reproduce and do not directly
provide a dense training signal" `[Sec. 3.5.1, pp. 6-7]`. And classical DPO
"does not explicitly encode layered safety and human-centric constraints"
`[Sec. 3.5.2, p. 7]`, while driving constraints come with a priority order.

So the validator checks each candidate policy against four layers and assigns
a severity by the highest one violated: legal regulation 4, vehicle limit 3,
driver preference 2, contextual evidence 1 `[Table 2, p. 7]`. Severity and
violation count form a core safety score `[Eq. 7, p. 7]`, which is combined
with evidence coverage and structural completeness at weights 0.5, 0.3, and
0.2 `[Eq. 8, p. 7]`. For
each prompt I sample candidates, take the best and worst by that score as a
preference pair, and weight the pair by the score gap. This "constructs
preference pairs without human comparison labels" `[Sec. 3.5.2, p. 8]`,
reducing preference-pair annotation effort while still relying on
teacher-assisted targets and manual policy audits (68.5% revised)
`[Sec. 3.1, pp. 4-5]` `[Inferred from design, Sec. 3.5.2, p. 8]`. The cost is
coupling to the hand-written validator: retrieval failures or within-layer rule
contradictions remain unhandled `[Sec. 6, p. 18]`, and the validator's own
metrics cannot act as the sole judge of quality `[Sec. 4.3, p. 10]`.

Two details keep this honest. ECPO is an auxiliary term on top of supervised
fine-tuning, not a replacement for it `[Sec. 3.5, p. 6; Eq. 12, p. 8]`, and
plain DPO in the same slot moves LowCtrl% on mixed only from 11.77 to 10.50
`[Table 7, p. 12]`. And I sample only K = 2 candidates: K = 8 leaves HAS at
87.67 against 88.78 while p95 latency grows from 1.54 s to 3.32 s
`[Table 10, p. 15]`.

### Stage 4: The Verdict, Near-Misses and Next Seeds (opening)

The claim stops where the evaluation stops. Everything above was measured
offline on datasets and by human raters reading policies. The protocol "cannot
capture closed-loop human adaptation, downstream vehicle dynamics, or
long-horizon operational benefits", and simulator and on-road studies are
future work `[Sec. 6, p. 17]`. Nothing here shows that a suggested action
changes what a driver does: the system does not "explicitly encode a
human-factor intervention model that guarantees the causal efficacy of
specific actuator suggestions" `[Sec. 6, p. 17]`. The mixed dataset pairs
drivers and scenes synthetically and "should not be interpreted as validating
causal coupling" `[Sec. 6, pp. 17-18]`. *(The full walkthrough continues with
teacher dependence, retrieval failures, and the next studies these gaps
specify.)*

### Transferable Research-Taste Checklist

1. **Turn a role boundary into a metric.** If your system must never do
   something, define the violation, count it, and put it in the main table.
   MILD's LowCtrl% showed that clean training data left 8 to 12% violations
   `[Table 6, p. 12]`. Reuse it whenever a constraint lives only in a prompt.
2. **Split models at an interface you can audit, then test what the interface
   drops.** MILD's split came with a masking ablation and an oracle-perception
   comparison `[Tables 8 and 11]`. Reuse it whenever you factor a pipeline.
3. **When preference labels are expensive, ask whether your domain already has
   an ordering.** Law over vehicle limits over driver preference over context
   became a scorer and then a training signal `[Table 2, p. 7]`. Reuse it in
   any domain with written rules.
4. **State what your evaluation cannot see, in the terms a critic would use.**
   Section 6 names closed-loop behavior and causal efficacy as untested
   `[Sec. 6, p. 17]`, which turns the limitation into the next paper's design.

*Reply "Mode 2 / 闯关模式" to run this paper as a decision-fork drill.*

---

## 3. Mode 2, Decision-Fork Sparring: one complete turn

*The fourth and final fork of a session on the same paper. Forks 1 to 3 are
omitted here.*

### The skill presents the fork

> **Fork 4 of 4: Evidence**
>
> **Situation.** Your strategy agent is trained. Part of its training signal
> came from an automatic rule-based scorer that you wrote: for each prompt it
> ranked candidate policies, and the model was pushed toward the higher-scoring
> one. You have offline datasets only. For a given driving situation there is
> no single correct policy, and several different suggestions can all be
> reasonable. A reviewer will ask: how do you know the trained agent is better?
>
> **Options.**
> - **A.** Report the scorer's own metrics (violation severity, hazard
>   coverage) on a held-out test set. Deterministic and reproducible.
> - **B.** Report text similarity (BLEU, ROUGE) between generated policies and
>   the reference policies.
> - **C.** Something else. Describe it.
>
> What would you choose, and why?

*The skill stops here and waits.*

### Sample user reply

> A. The test set is held out, so there's no leakage, and a deterministic
> scorer is reproducible. B is wrong for this task: you said several policies
> can be reasonable, so similarity to one reference punishes good answers.

### The skill reveals and compares

> **What the paper did.** I reported the scorer-derived metrics, and I added a
> judge that had no part in training. Two independent human experts, blinded
> to which model wrote each policy, audited a stratified sample on three
> yes-or-no items: no constraint violation, no obvious safety risk, key
> actions supported by evidence. A disagreement between them counted as a no.
> The paper gives the reason in four words: "to avoid homologous assessment"
> `[Sec. 4.3, p. 10]`. I then reported how the two judges relate: a Spearman
> correlation of 0.87 (p = 0.002) between the validator score and the human
> audit score `[Sec. 4.3, p. 10]`. Twenty drivers also rated policies on
> adequacy, comfort, and explanation in the joint-perception study
> `[Sec. 4.5.3, pp. 13-14]`.
>
> **Where your instinct was sharp.** Rejecting B. The paper makes the same
> argument: "there is rarely a single ground-truth action sequence"
> `[Sec. 3.5.1, pp. 6-7]`, and its limitations repeat that "multiple advisory
> policies may be reasonable under the same constraints" `[Sec. 6, p. 18]`.
> You read the task structure before choosing a metric.
>
> **What A misses.** A held-out test set protects against leakage of samples.
> It does not protect against evaluation with a training-coupled metric. The
> model was optimized to score well under this validator, so a high validator
> score on new prompts shows the model learned what the validator rewards.
> Whether that matches what a human would call a good policy is a separate
> question, and A cannot answer it.
>
> The paper has a case where the difference shows. Remove the evidence term
> from the training objective, and on AIDE the offline hazard metric barely
> moves (HazF1 73.10 against 73.45 for the full objective) while the human
> audit score falls from 88.78 to 80.20 `[Table 7, p. 12; Sec. 4.5.1,
> pp. 12-13]`. Under option A alone, those two models look the same.
>
> **Research-Taste Debrief** *(shortened; drawn from this reply only)*
>
> - **Strongest instinct.** You checked whether a metric's assumption (one
>   correct answer) holds for the task before using it.
> - **Blind spot to watch.** Independence between the training signal and the
>   evaluation. Ask of your own designs: did anything that shaped the model
>   also grade it?
> - **Takeaways.** (1) Evaluate with a judge the training signal never saw
>   `[Sec. 4.3]`. (2) Report the agreement between your proxy and that judge,
>   so readers know how far the proxy can be trusted `[Sec. 4.3]`. (3) Look
>   for the ablation where proxy and judge disagree; it shows what the proxy
>   is blind to `[Table 7]`.
