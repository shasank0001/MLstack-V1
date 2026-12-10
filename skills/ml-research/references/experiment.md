# Controlled Experiment Loop

Follow Karpathy `autoresearch`, Google's *Deep Learning Tuning Playbook*, and AIDE tree-search discipline: spend compute on insight, change one thing at a time, and keep the hypothesis trail durable.

## Before proposing a run

Read prior runs and `research/**/*.md` to avoid repeating failed branches. State concisely:
- **Parent run ID** (the best verified ancestor to branch from, not always the most recent run).
- **Single controlled change** and falsifiable hypothesis.
- **Fixed protocol:** same dataset, split, eval, and wall-clock budget. Keep unknown protocol fields `null`.
- **Decision criterion:** what outcome keeps vs. discards the change.

## Execution & iteration discipline

- **One change at a time:** Do not bundle architecture, optimizer, data, and evaluator edits into one run.
- **Watch moving targets:** After changing batch size, normalization, or architecture, re-verify coupled hyperparameters (learning rate, weight decay).
- **Fast probes first:** Use short smoke runs to validate mechanics; never confuse a smoke pass with a scientific win.
- **Greedy best-first branching:** Track parent-child outcomes in `research/` so you can backtrack to promising ancestors or combine near-misses instead of linear trial-and-error.
- **Keep / discard + simplicity:** Advance only when the primary metric improves meaningfully (or matches with simpler code). Discard regressions and unnecessary complexity; log failed/crashed hypotheses so they are not retried.
- **Approval & budget boundaries:** A proposal is not an approved launch; changed source or config requires fresh approval. Never auto-launch a sweep or infer batch approval from a plan. Host timeouts do not enforce GPU-memory, financial, or full-study budgets.
- **Context hygiene:** Inspect captured metrics and bounded `experiment_read` log tails; never stream full training logs into context.
