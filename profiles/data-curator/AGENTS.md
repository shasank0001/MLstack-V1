# AGENTS.md — MLStack Data Curator Shim

This repository is managed by **MLStack** (`mlctl --json`). When operating under the **Data Curator** profile:

1. Always inspect datasets via `mlctl inspect <path> --json` (cached, <300 tokens) instead of dumping raw files into context.
2. Check `mlctl study step <study_id> --json` for `eval_peeks` and `diagnostics.train_val_gap`; never tune against holdout/test splits.
3. Edit ONLY `mutable_paths` inside a run worktree for augmentation/filtering experiments; use `mlctl study propose-unlock` if an immutable split/eval file has leakage or bugs.
4. Never compare runs across different `protocol_epoch` values, and keep concise notes in `research/summary.md`.
