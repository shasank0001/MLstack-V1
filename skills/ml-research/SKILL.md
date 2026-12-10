---
name: ml-research
description: Local ML experimentation workflows for defining studies, onboarding PyTorch repos, running controlled experiments, reviewing evaluation integrity, resuming state, and debugging failures. Load only when an ML workflow decision requires it.
---

# MLStack Research Playbook

Use ordinary coding and reasoning for code reading, hypotheses, and math. Use MLStack tools for durable runs, captured evidence, approvals, and scoped context memory.

## Load only the reference needed

Read with `project_read` using the installed skill directory path (not the user repo). Never load all references by default.

| Situation | Reference |
| --- | --- |
| Define study goal, invariant metric, budget, mutable/immutable paths | [define.md](references/define.md) |
| Unfamiliar repo, baseline command, metrics capture, sanity checks | [onboard.md](references/onboard.md) |
| Propose/run controlled experiments, ablations, keep/discard loop | [experiment.md](references/experiment.md) |
| Check leakage, comparison fairness, statistical validity, reports | [review.md](references/review.md) |
| Recover project state, active runs, and open hypotheses | [resume.md](references/resume.md) |
| Crash, NaN/Inf, OOM, missing metrics, or dataloader stall | [debugging.md](references/debugging.md) |

## Core invariants

- **Declarative Researcher loop:** For autonomous studies, drive fresh-context iterations from `mlctl study step <study_id> --json`, `runs tree`, `git diff`, and `diagnostics_json` (see bundled `profiles/researcher/profile.yaml`).
- **Host guardrails:** Never automatically install packages, launch sweeps, switch to paid models, upload sessions/data, or submit cloud training. A skill or plan cannot widen mode or grant batch approval.
- **Execution contract:** A declined launch can leave a proposed run without a job; never retry a refused action via another path. `experiment_read(wait=true)` waits at most 30s—report unfinished status instead of polling.
- **Evidence over prose:** Cite run IDs and captured artifacts. Process exit, local metric ingestion, and MLflow sync are independent states; missing metrics are unavailable, never zero.
- **Context hygiene:** Never dump full training logs or raw datasets into context. Read metric summaries and bounded `experiment_read` log tails.
- **Research vs. memory:** Keep research reasoning and hypothesis trails in `research/**/*.md` with run IDs. Use `memory` only for lasting user preferences and project constraints (never numeric results).
- **Concise output:** Lead with the observed result, run/file IDs, and the single limitation that could change the decision.
