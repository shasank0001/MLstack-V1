# Evidence-Driven ML Debugging

Locate the earliest failing boundary before changing training code. Never rerun training to fix a tracking-only error, and never hide NaNs to force ingestion.

## 1. Separate failure layers

| Observation | Investigate first |
| --- | --- |
| Nonzero exit or signal | Actual traceback (`experiment_read` log tails), timeout/limits, implicated code |
| Exited 0, metrics missing | Writer path (`MLSTACK_METRICS_PATH`), eval branch, atomic write |
| Exited 0, ingestion failed | Non-finite floats (`allow_nan=False`), schema/types, stale file |
| Local metrics valid, MLflow failed | Tracking URI/env error; keep local evidence, do not retrain |
| Missing supervisor, unknown child | Existing managed recovery/stop; never signal unverified PIDs |

## 2. Targeted diagnosis ladders

- **NaN / Inf:** Find the earliest non-finite boundary: inputs → forward → loss → backward → optimizer step → JSON serialization. Under AMP, watch `GradScaler` scale collapse; cast `log`/`softmax`/divisions to `fp32`; enable `torch.autograd.set_detect_anomaly(True)` briefly on a small batch, then remove it.
- **OOM:** Check allocator message, tensor shapes, retained graphs (`.item()` / `.detach()`), and batch size. Exit 137 alone does not prove GPU OOM. Do not clear unrelated processes or caches to make a test pass.
- **Slow / GPU-idle:** Compare steps/sec at `num_workers=0` vs `>0`; check `pin_memory`, `persistent_workers`, host-device `.item()` syncs, and CPU transforms.

Fix the smallest supported cause and verify with a cheap local check or bounded managed run. Report the observed failure, root boundary, verification, and remaining uncertainty.
