# Repository Onboarding & Sanity Gates

Establish the smallest working baseline and structured metric capture without rewriting the repo.

## 1. Map the actual path

Read README, lock/env files, and the documented entrypoint to locate:
- Exact working directory, interpreter/environment, and baseline command.
- Data location, split construction, and primary metric definition/aggregation.
- Existing JSON/MLflow outputs and expected runtime/device.

Do not substitute interpreters, install packages, or run speculative probes when the documented command is clear.

## 2. Connect structured metrics (if missing)

Reuse existing compatible JSON or imported MLflow output first. Otherwise add minimal instrumentation writing strict JSON (`allow_nan=False`) atomically (temp file + rename) to `os.environ['MLSTACK_METRICS_PATH']`:

```json
{"schema_version": 1, "metrics": [{"name": "val_accuracy", "value": 0.81, "step": 0}]}
```

Never drop NaNs to manufacture valid JSON. Values must be finite numbers, steps nonnegative integers, `(name, step)` pairs unique, and optional timestamps integer Unix milliseconds. Avoid fixed paths or pre-existing files—launch rejects stale metrics files. Source edits invalidate earlier launch approval. Keep unknown protocol identities `null`, and narrow `source_files` to relevant code/config rather than datasets or generated outputs.

## 3. Ordered sanity gates (Karpathy sequence)

Before costly tuning, resolve concrete uncertainties in order (skip gates already proven by existing evidence). In `discuss`/`plan`, describe the check and expected evidence; executing checks requires `act` mode and host approval:
1. **Inspect a batch:** verify shapes, dtypes, label range, masks, and `train()` vs `eval()` mode.
2. **Dumb baseline:** confirm zero-input or constant-prediction score establishes the chance floor.
3. **Init loss:** verify step-0 loss matches analytic expectation (e.g. `-log(1/C)` for balanced `C`-class cross-entropy).
4. **Overfit one batch (diagnostic, not universal pass/fail):** drive loss near zero on 2–32 clean examples (temporarily disabling strong augmentation/dropout if needed, then restoring). Failure points to a model, loop, or noisy/ambiguous label issue.

Record the verified baseline run ID before starting optimization.
