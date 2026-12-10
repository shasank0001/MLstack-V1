# AGENTS.md — MLStack Researcher Shim

This repository is managed by **MLStack** (`mlctl --json`). Any coding agent (Pi, Claude Code, Codex) operating here MUST follow this contract:

1. **Read state first:** Run `mlctl study step <study_id> --json` (or `mlctl status --json` / `mlctl runs tree --json`) at the start of every turn. All read-only `mlctl` commands read `.mlstack/ledger.db` directly in WAL mode with no daemon.
2. **Never edit `.mlstack/` or `immutable_paths` directly:**
   - In autonomous studies, edit ONLY `mutable_paths` inside the worktree returned by `mlctl run propose`.
   - If an immutable eval/split file has a bug, submit a unified patch via `mlctl study propose-unlock <study_id> --patch <file> --reason "<why>" --json` and pause for human approval.
3. **Use `mlctl` for execution, comparison, and promotion:**
   - Launch runs via `mlctl run propose` → `mlctl run launch` (never ad-hoc training shells that bypass locks, watchdogs, and `eval_peeks`).
   - Compare runs via `mlctl compare` (never compare across different `protocol_epoch` values).
   - Confirm multi-seed winners via `mlctl study promote <study_id> --runs <id1,id2,...>`.
4. **Stay evidence-driven & concise:** Base every hypothesis on `runs tree`, `git diff`, and `diagnostics.json` (`loss_slope_*`, `train_val_gap`, `peak_vram_mib`, `steps_per_sec`, `flags`), and record brief iteration notes in `research/summary.md`.
