# Resume Research State

Recover only the state needed for the next decision without re-reading raw logs or repeating finished work.

1. **Read structured state first:** Inspect recent runs (`experiment_read`), active/unreconciled jobs, the refreshed memory snapshot, and the `research/` index.
2. **Distinguish state:** Separate proposed runs (no job), active/unreconciled jobs, completed runs, and superseded conclusions. Never infer a live process from old logs or relaunch blindly when a supervisor is missing.
3. **Recover only needed notes:** Read only the relevant `research/**/*.md` notes (and run git status/diff only if in `act` mode with approval) to recover:
   - Current objective and active constraints.
   - Verified baseline and best candidate run IDs.
   - Failed/discarded hypotheses (so they are not retried).
   - The single next unresolved decision.

Current explicit user direction overrides stale plans or old preferences. An old approval or saved plan does not authorize a new launch. Return a brief state summary and the next bounded action.
