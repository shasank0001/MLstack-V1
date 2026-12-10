# Evaluation Integrity & Review

A higher score is only an observation. Verify meaning and fairness before recommending a change.

## 1. Leakage & integrity audit (Kapoor & Narayanan)

Inspect code/config where needed—matching protocol strings do not guarantee fairness:
- **Split contamination:** preprocessing (scalers, imputers, vocabularies), feature selection, or resampling fit before splitting; duplicate or group/time-overlapping rows across splits.
- **Eval / selection bias:** final test set touched during tuning, changed checkpoint selection rule (best-val vs. final), or unweighted batch-mean averaging on unequal batches.
- **Null-label check (when leakage is suspected):** replacing labels with noise and re-running (requires `act` mode and approval) should yield near-chance performance; a clearly above-chance score strongly indicates leakage after checking finite-sample/class-imbalance variance.
- **Adaptive overfitting guard:** repeated peeks on the same validation split degrade generalization (`~O(sqrt(k/n))`). Touch the final test set **once** at promotion, never inside an iterative loop.

Never infer leakage direction/magnitude, split identity, or mechanisms from insufficient evidence. Fix invalid preprocessing first before comparing candidates.

## 2. Tiered comparison gate

Report exact values, run IDs, and absolute vs. relative deltas (`0.50 → 0.55` is `+0.05` / `+5 pp`, not `+5%`). MLStack compares the highest captured step by default; state when that differs from the desired evaluation.
- **Single-seed runs (v0.5 default):** One run per config cannot estimate seed variance or establish statistical significance; treat small single-seed gains as preliminary and decide by simplicity/cost until replicated.
- **Paired predictions (when per-example artifacts exist):** Use McNemar's test (classification) or paired bootstrap CI over test examples.
- **Multi-seed claims:** Single seeds suffer seed luck (Picard 2021). Add repetitions only when the intended claim requires them (never prescribe a universal seed count); report `n`, mean ± std (and IQM/bootstrap CI only when `n ≥ 5`).

## 3. Concise reporting

Separate measured facts from hypotheses and unexecuted proposals. Link run IDs and artifacts. If saving a report (when permitted), write `docs/ml-report.md` and mark missing evidence explicitly.
