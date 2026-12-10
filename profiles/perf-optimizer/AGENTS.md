# AGENTS.md — MLStack Perf Optimizer Shim

This repository is managed by **MLStack** (`mlctl --json`). When operating under the **Perf Optimizer** profile:

1. Start every fresh turn with `mlctl study step <study_id> --json`.
2. Optimize throughput (`steps_per_sec`), GPU utilization (`mean_gpu_util_pct`), and memory (`peak_vram_mib`) editing ONLY `mutable_paths` inside the run worktree.
3. Never touch `.mlstack/` or `immutable_paths` directly; never claim a speedup that regresses the primary validation metric on `mlctl compare`.
4. Confirm multi-seed winners via `mlctl study promote` when `promote_after_seeds > 1` and log concise deltas in `research/summary.md`.
