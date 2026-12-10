# Define the Study

Produce a crisp study contract (Karpathy `program.md` style) before optimizing a score. Ask only questions whose answers materially change the work; offer reversible defaults for routine choices.

## Study contract checklist

1. **Decision & baseline:** What concrete failure or task is being solved, and what dumb/simple baseline must ML beat?
2. **Primary metric (invariant):** Name, direction (`maximize`/`minimize`), aggregation, and invariance property (must not be gameable by allowed code changes, e.g., `val_bpb` over raw token loss when vocab can change).
3. **Evaluation & scope boundary:**
   - Exact dataset version, split unit (time/user/group), and held-out test policy (never iterate on the final test set). Unknown provenance or labels remain unknown; do not invent a dataset identity.
   - **Recorded scope intent** (advisory in v0.5, not host-enforced): list which eval/split files should stay untouched vs. which model/training files are allowed to change.
4. **Budget & stopping:** Per-run wall-clock timeout, expected attempt count, and local hardware limits.
5. **Keep / discard rule:** What improvement clears noise? Apply the **simplicity criterion**: equal score with simpler/less code is a win; tiny gains with high complexity are discarded.

If asked to save artifacts (in a mode that permits writes), write the brief to `docs/ml-project.md` and milestones to `plan.md`. Keep decisions, defaults, and open unknowns distinct. A saved brief or plan is a decision record, not approval to execute experiments.
