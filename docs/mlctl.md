# `mlctl` Control Plane & Autonomous Study Reference

`mlctl` (`node dist/mlctl.js`) is MLStack's canonical, agent-agnostic CLI with zero LLM or Pi dependencies. All read-only commands read `.mlstack/ledger.db` directly in SQLite WAL mode.

## Command Summary

| Group | Commands |
| --- | --- |
| **Project** | `mlctl init`, `mlctl status [--study <id>]`, `mlctl reconcile`, `mlctl events [--since <seq>] [--limit <n>] [--aggregate <id>] [--type <type>]` |
| **Studies** | `mlctl study create --title <t> --hypothesis <h> [--mode interactive\|autonomous] [--config <json>] [--root-run <id>]`, `study list`, `study show <id>`, `study approve <id>`, `study adopt-baseline <id> --run <run_id>`, `study stop\|complete\|resume <id> [--reason <text>]` |
| **Autonomous Loop** | `mlctl study step <id> [--prompt]`, `study candidates <id>`, `study promote <id> --runs <ids> [--baseline <ids>] [--dry-run]`, `study prune <id> [--keep-top-k <k>] [--dry-run]`, `study report <id> [--out <file.html>]` |
| **Unlock Escape Hatch** | `mlctl study propose-unlock <id> --patch <file> --reason <text> [--by <author>]`, `study approve-unlock <id>`, `study reject-unlock <id> [--reason <text>]` |
| **Runs & Evidence** | `mlctl run propose --study <id> (--spec <file> \| --spec-json <json> \| --name <n> [--parent <id>] [--seed <int>] [--timeout <sec>] [--artifacts <a,b>])`, `run approve <id>`, `run launch <id>`, `run wait <id> [--timeout <sec>]`, `run show <id>`, `runs [--study <id>] [--status <s>]`, `runs tree [--study <id>]`, `diff <id>`, `logs <id> [--tail <bytes>]`, `cancel <id> [--orphan]` |
| **Comparison** | `mlctl compare <base> <cand> [--aggregation final\|best\|mean] [--seed <int>]`, `mlctl compare --baseline <ids> --candidate <ids>` |
| **Data & Profiles** | `mlctl dataset inspect <path> [--label <col>] [--no-cache]` (alias: `mlctl inspect`), `mlctl profile list`, `mlctl profile show [name]` |
| **Telemetry Sinks** | `mlctl sink list`, `mlctl sink status [<run_id>]`, `mlctl sink retry <run_id> [--sink <name>]` |

Human-approval boundaries (`study approve`, `study approve-unlock`, `run approve`, `cancel --orphan`) require an interactive TTY and fail closed in non-TTY agent shells unless explicitly authorized by host confirmation callbacks or `MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL=1` + `--yes`.

## Autonomous Study Config (`--config study.json`)

```json
{
  "command_template": ["/path/to/python", "train.py"],
  "eval_command_template": ["/path/to/python", "eval.py"],
  "metric": "val_loss",
  "direction": "minimize",
  "protocol": { "dataset": "tinyshakespeare-v1", "split": "val", "evaluation": "bpb-v1" },
  "immutable_paths": ["eval.py"],
  "mutable_paths": ["train.py"],
  "symlink_caches": { "datasets": "datasets" },
  "max_runs": 25,
  "max_wall_time_sec": 180,
  "max_total_wall_time_sec": 3600,
  "promote_after_seeds": 2,
  "promote_require_ci": false,
  "auto_promote": true,
  "keep_top_k": 3,
  "auto_prune": true,
  "warn_eval_peeks": 30,
  "sandbox": { "mode": "auto", "allow_network": false, "memory_max": "16G", "tasks_max": 512 },
  "sinks": ["mlflow"],
  "watchdogs": {
    "startup_grace_sec": 60,
    "idle_window_sec": 180,
    "enable_baseline_pruning": false,
    "baseline_prune_align": "wall_time",
    "asha_rungs": []
  }
}
```

## Key v1.1–v1.2 Capabilities

- **Linux Sandbox (`sandbox.mode: "auto" | "required" | "off"`):** Uses unprivileged `bubblewrap` (`--ro-bind / /`, `--unshare-net`, read-only `immutable_paths` & `symlink_caches`, read-only worktree during Phase 2 `eval`, NVIDIA/DRI GPU passthrough) plus optional `systemd-run --user --scope` cgroups v2 (`MemoryMax`, `CPUQuota`, `TasksMax`).
- **Context-Resetting `study step` Packet:** Bounds `runs_tree` for 100+ run studies, caches summary metrics in `ledger.db` (schema v3 with indexed JSON expressions), includes `latest_run.error_excerpt` on failures, and computes zero-token `search_guidance` (`stagnation_count`, `pareto_frontier`, `dead_branches`, `recent_sibling_attempts`, `eval_peeks_warning`, `duplicate_digest_warning`).
- **Statistical Comparison:** Reports deterministic paired/unpaired bootstrap 95% CIs (`n >= 5`), `rliable` `probability_of_improvement`, exact/MC `paired_permutation_p_value`, and mutable-only `tie_breaker_diff` (preserved across multi-seed groups with identical `source_digest`).
- **Offline HTML Report:** `mlctl study report <study_id> --out report.html` generates a zero-dependency dark-mode HTML5 dashboard with inline SVG trajectory and Pareto plots, lineage table, promotions, and `eval_peeks`.
