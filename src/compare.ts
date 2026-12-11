import { Store } from './store.js';
import { comparisonFacts, metricPoints } from './core.js';
import { computeMutableDiffStats, gitRefExists } from './worktree.js';
import type { MetricPoint, Run, Study } from './types.js';

export type AggregationPoint = 'final' | 'best' | 'mean';

export interface StatisticalComparison {
  compatibility: 'comparable' | 'not_directly_comparable' | 'insufficient_information';
  reasons: string[];
  metric: string;
  direction: 'maximize' | 'minimize';
  protocol_epoch: number;
  aggregation_point: AggregationPoint;
  paired: boolean;
  n_baseline: number;
  n_candidate: number;
  n: number;
  rng_seed: number;
  baseline_values: { run_id: string; seed: number | null; value: number }[];
  candidate_values: { run_id: string; seed: number | null; value: number }[];
  baseline_mean: number | null;
  candidate_mean: number | null;
  delta: number | null;
  probability_of_improvement: number | null;
  paired_permutation_p_value: number | null;
  bootstrap_ci: { lower: number; upper: number; level: number; resamples: number } | null;
  ci_omitted_reason: string | null;
  tie_breaker_diff: {
    run_id: string;
    parent_run_id: string | null;
    lines_added: number;
    lines_removed: number;
    files_changed: number;
    mutable_paths_only: boolean;
  } | null;
}

/** Deterministic Mulberry32 PRNG for reproducible bootstrap CIs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function aggregateMetric(points: MetricPoint[], metric: string, direction: 'maximize' | 'minimize', point: AggregationPoint): number | null {
  const series = points.filter(p => p.name === metric).sort((a, b) => a.step - b.step);
  if (series.length === 0) return null;
  if (point === 'final') return series.at(-1)!.value;
  if (point === 'mean') return series.reduce((sum, p) => sum + p.value, 0) / series.length;
  return series.reduce((best, p) => (direction === 'maximize' ? Math.max(best, p.value) : Math.min(best, p.value)), series[0]!.value);
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** RLiable-style pairwise Probability of Improvement: P(candidate beats baseline), ties count as 0.5. */
function probabilityOfImprovement(baseline: number[], candidate: number[], direction: 'maximize' | 'minimize'): number | null {
  if (baseline.length === 0 || candidate.length === 0) return null;
  let wins = 0;
  const total = baseline.length * candidate.length;
  for (const b of baseline) {
    for (const c of candidate) {
      if (Math.abs(c - b) <= 1e-12) wins += 0.5;
      else if (direction === 'maximize' ? c > b : c < b) wins += 1;
    }
  }
  return Math.round((wins / total) * 1e6) / 1e6;
}

/** Non-parametric two-sided paired sign-flip permutation test (exact for n <= 12, seeded Monte Carlo for n > 12). */
function pairedPermutationPValue(baseline: number[], candidate: number[], rngSeed: number, resamples = 2000): number | null {
  const n = baseline.length;
  if (n < 2 || candidate.length !== n) return null;
  const diffs = baseline.map((b, i) => candidate[i]! - b);
  const obs = Math.abs(mean(diffs));
  if (obs <= 1e-12) return 1;
  if (n <= 12) {
    const total = 1 << n;
    let extreme = 0;
    for (let mask = 0; mask < total; mask++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += ((mask >> i) & 1) ? diffs[i]! : -diffs[i]!;
      if (Math.abs(sum / n) >= obs - 1e-12) extreme += 1;
    }
    return Math.round((extreme / total) * 1e6) / 1e6;
  }
  const rand = mulberry32(rngSeed ^ 0x9E3779B9);
  let extreme = 0;
  for (let b = 0; b < resamples; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += rand() < 0.5 ? diffs[i]! : -diffs[i]!;
    if (Math.abs(sum / n) >= obs - 1e-12) extreme += 1;
  }
  return Math.round(((extreme + 1) / (resamples + 1)) * 1e6) / 1e6;
}

function bootstrapDeltaCI(
  baseline: number[],
  candidate: number[],
  paired: boolean,
  rngSeed: number,
  resamples = 2000,
): { lower: number; upper: number; level: number; resamples: number } {
  const rand = mulberry32(rngSeed);
  const deltas: number[] = [];
  for (let b = 0; b < resamples; b++) {
    if (paired) {
      let sum = 0;
      for (let i = 0; i < baseline.length; i++) {
        const idx = Math.floor(rand() * baseline.length);
        sum += candidate[idx]! - baseline[idx]!;
      }
      deltas.push(sum / baseline.length);
    } else {
      let sumA = 0;
      for (let i = 0; i < baseline.length; i++) sumA += baseline[Math.floor(rand() * baseline.length)]!;
      let sumB = 0;
      for (let i = 0; i < candidate.length; i++) sumB += candidate[Math.floor(rand() * candidate.length)]!;
      deltas.push(sumB / candidate.length - sumA / baseline.length);
    }
  }
  deltas.sort((a, b) => a - b);
  const lower = deltas[Math.floor(0.025 * resamples)]!;
  const upper = deltas[Math.min(resamples - 1, Math.floor(0.975 * resamples))]!;
  return { lower, upper, level: 0.95, resamples };
}

export function runMutableDiffVsParent(store: Store, run: Run): {
  run_id: string;
  parent_run_id: string | null;
  lines_added: number;
  lines_removed: number;
  files_changed: number;
  mutable_paths_only: boolean;
} | null {
  const study: Study = store.study(run.study_id);
  const mutablePaths = study.config?.mutable_paths ?? null;
  if (run.worktree_branch && gitRefExists(store.root, run.worktree_branch)) {
    let parentRef: string | null = study.base_ref ?? null;
    if (run.parent_run_id) {
      try {
        const parent = store.run(run.parent_run_id);
        if (
          (parent.protocol_epoch ?? 1) === (run.protocol_epoch ?? 1) &&
          parent.worktree_branch &&
          gitRefExists(store.root, parent.worktree_branch)
        ) {
          parentRef = parent.worktree_branch;
        }
      } catch { /* Fall back to study base_ref. */ }
    }
    if (parentRef && gitRefExists(store.root, parentRef)) {
      const stats = computeMutableDiffStats(store.root, parentRef, run.worktree_branch, mutablePaths);
      if (stats) {
        return {
          run_id: run.id,
          parent_run_id: run.parent_run_id ?? null,
          ...stats,
          mutable_paths_only: !!(mutablePaths && mutablePaths.length > 0),
        };
      }
    }
  }
  if (run.diff_stats) {
    return {
      run_id: run.id,
      parent_run_id: run.parent_run_id ?? null,
      lines_added: run.diff_stats.lines_added,
      lines_removed: run.diff_stats.lines_removed,
      files_changed: run.diff_stats.files_changed,
      mutable_paths_only: !!(mutablePaths && mutablePaths.length > 0),
    };
  }
  return null;
}

/**
 * Deterministic group/pair comparison for `mlctl compare`:
 * - Refuses cross-epoch comparisons (throws an Error).
 * - Reports mutable-only lines_added/lines_removed vs parent_run_id as tie-breaker.
 * - Reports n, paired/unpaired, fixed rng_seed, declared aggregation_point.
 * - Omits bootstrap CI when n < 5.
 */
export function compareRunsStatistical(
  store: Store,
  baselineIds: string[],
  candidateIds: string[],
  options: { aggregation?: AggregationPoint; rngSeed?: number } = {},
): StatisticalComparison {
  if (!baselineIds.length || !candidateIds.length) {
    throw new Error('Both baseline and candidate run IDs are required');
  }
  const uniqueBase = new Set(baselineIds);
  const uniqueCand = new Set(candidateIds);
  if (uniqueBase.size !== baselineIds.length || uniqueCand.size !== candidateIds.length) {
    throw new Error('Duplicate run IDs are not allowed within baseline or candidate groups');
  }
  for (const id of uniqueBase) {
    if (uniqueCand.has(id)) throw new Error(`Run ${id} cannot appear in both baseline and candidate groups`);
  }
  const baselineRuns = baselineIds.map(id => store.run(id));
  const candidateRuns = candidateIds.map(id => store.run(id));
  const allRuns = [...baselineRuns, ...candidateRuns];

  // Hard refusal on cross-epoch comparisons.
  const epochs = [...new Set(allRuns.map(r => r.protocol_epoch ?? 1))];
  if (epochs.length > 1) {
    throw new Error(`Refusing cross-epoch comparison: runs span protocol_epoch values [${epochs.join(', ')}]`);
  }
  const protocolEpoch = epochs[0]!;

  const aggregation: AggregationPoint = options.aggregation ?? 'final';
  const rngSeed = options.rngSeed ?? 20261210;
  const first = baselineRuns[0]!;
  const reasons: string[] = [];
  let mismatch = false;
  let missing = false;

  // Validate protocol/metric consistency across ALL runs (catching non-null conflicts even when first has null).
  for (const field of ['dataset', 'split', 'evaluation'] as const) {
    const nonNull = new Set(allRuns.map(r => r.spec.protocol[field]).filter((v): v is string => !!v));
    if (nonNull.size > 1) {
      mismatch = true;
      reasons.push(`Different ${field}: ${[...nonNull].join(' / ')}`);
    }
    if (allRuns.some(r => !r.spec.protocol[field])) {
      missing = true;
      reasons.push(`Unknown ${field} identity`);
    }
  }
  const metricsSet = new Set(allRuns.map(r => `${r.spec.metric}::${r.spec.direction}`));
  if (metricsSet.size > 1) {
    mismatch = true;
    reasons.push('Different primary metric or optimization direction');
  }
  for (const run of allRuns.slice(1)) {
    const facts = comparisonFacts(store, first.id, run.id);
    if (facts.compatibility === 'not_directly_comparable') {
      mismatch = true;
      reasons.push(...facts.reasons);
    } else if (facts.compatibility === 'insufficient_information') {
      missing = true;
      reasons.push(...facts.reasons);
    }
  }

  const extract = (runs: Run[]) => runs.map(run => {
    let pts: MetricPoint[] = [];
    if (run.ingestion === 'complete') {
      try { pts = metricPoints(store, run); }
      catch (error) {
        missing = true;
        reasons.push(`Metric evidence unreadable for ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const value = aggregateMetric(pts, run.spec.metric, run.spec.direction, aggregation);
    if (value === null) { missing = true; reasons.push(`Primary metric unavailable for ${run.id}`); }
    if (run.status !== 'completed') { missing = true; reasons.push(`${run.id} status is ${run.status}`); }
    return { run_id: run.id, seed: run.spec.seed ?? null, value };
  });

  const rawBase = extract(baselineRuns);
  const rawCand = extract(candidateRuns);
  const validBase = rawBase.filter((x): x is { run_id: string; seed: number | null; value: number } => x.value !== null);
  const validCand = rawCand.filter((x): x is { run_id: string; seed: number | null; value: number } => x.value !== null);

  // Detect whether groups are paired by identical seed sets.
  let paired = false;
  let baseOrdered = validBase;
  let candOrdered = validCand;
  if (validBase.length === validCand.length && validBase.length > 0 &&
      validBase.every(x => x.seed !== null) && validCand.every(x => x.seed !== null)) {
    const baseSeeds = validBase.map(x => x.seed!).sort((a, b) => a - b);
    const candSeeds = validCand.map(x => x.seed!).sort((a, b) => a - b);
    if (baseSeeds.every((s, i) => s === candSeeds[i]) && new Set(baseSeeds).size === baseSeeds.length) {
      paired = true;
      baseOrdered = [...validBase].sort((a, b) => a.seed! - b.seed!);
      candOrdered = [...validCand].sort((a, b) => a.seed! - b.seed!);
    }
  }

  const nBaseline = baseOrdered.length;
  const nCandidate = candOrdered.length;
  const n = Math.min(nBaseline, nCandidate);
  const compatibility = mismatch ? 'not_directly_comparable' : missing ? 'insufficient_information' : 'comparable';

  const baselineMean = nBaseline > 0 ? mean(baseOrdered.map(x => x.value)) : null;
  const candidateMean = nCandidate > 0 ? mean(candOrdered.map(x => x.value)) : null;
  const delta = baselineMean !== null && candidateMean !== null && compatibility !== 'not_directly_comparable'
    ? candidateMean - baselineMean
    : null;
  const probImprove = compatibility !== 'not_directly_comparable' && nBaseline > 0 && nCandidate > 0
    ? probabilityOfImprovement(baseOrdered.map(x => x.value), candOrdered.map(x => x.value), first.spec.direction)
    : null;
  const permPValue = compatibility !== 'not_directly_comparable' && paired && n >= 2
    ? pairedPermutationPValue(baseOrdered.map(x => x.value), candOrdered.map(x => x.value), rngSeed)
    : null;

  let bootstrapCi: StatisticalComparison['bootstrap_ci'] = null;
  let ciOmittedReason: string | null = null;
  if (compatibility === 'not_directly_comparable') {
    ciOmittedReason = 'runs are not directly comparable';
  } else if (n < 5) {
    ciOmittedReason = `omitted when n < 5 (observed n=${n})`;
  } else {
    bootstrapCi = bootstrapDeltaCI(
      baseOrdered.map(x => x.value),
      candOrdered.map(x => x.value),
      paired,
      rngSeed,
    );
  }

  let tieBreakerTarget: Run | null = null;
  if (candidateRuns.length === 1) {
    tieBreakerTarget = candidateRuns[0]!;
  } else if (candidateRuns.length > 1) {
    const digests = new Set(candidateRuns.map(r => r.provenance?.source_digest).filter((d): d is string => !!d));
    if (digests.size === 1) tieBreakerTarget = candidateRuns[0]!;
  }
  const tieBreakerDiff = tieBreakerTarget ? runMutableDiffVsParent(store, tieBreakerTarget) : null;

  return {
    compatibility,
    reasons: [...new Set(reasons)],
    metric: first.spec.metric,
    direction: first.spec.direction,
    protocol_epoch: protocolEpoch,
    aggregation_point: aggregation,
    paired,
    n_baseline: nBaseline,
    n_candidate: nCandidate,
    n,
    rng_seed: rngSeed,
    baseline_values: baseOrdered,
    candidate_values: candOrdered,
    baseline_mean: baselineMean,
    candidate_mean: candidateMean,
    delta,
    probability_of_improvement: probImprove,
    paired_permutation_p_value: permPValue,
    bootstrap_ci: bootstrapCi,
    ci_omitted_reason: ciOmittedReason,
    tie_breaker_diff: tieBreakerDiff,
  };
}

export interface RunTreeNode {
  id: string;
  name: string;
  study_id: string;
  parent_run_id: string | null;
  status: Run['status'];
  protocol_epoch: number;
  metric: string;
  final_value: number | null;
  delta_vs_parent: number | null;
  worktree_branch: string | null;
  diff_stats: Run['diff_stats'];
  diagnostics_summary: {
    flags: string[];
    wall_time_sec: number | null;
    peak_vram_mib: number | null;
    steps_per_sec: number | null;
    loss_slope_overall: number | null;
    train_val_gap: number | null;
  } | null;
  children: RunTreeNode[];
}

export function buildRunTree(store: Store, studyId?: string): RunTreeNode[] {
  const runs = studyId ? store.runsForStudy(studyId) : store.list<Run>('runs');
  const valueMap = new Map<string, number | null>();
  for (const run of runs) {
    let val: number | null = null;
    if (run.ingestion === 'complete') {
      if (run.summary_metrics && run.summary_metrics.primary_final !== undefined) {
        val = run.summary_metrics.primary_final;
      } else {
        try {
          const pts = metricPoints(store, run);
          val = aggregateMetric(pts, run.spec.metric, run.spec.direction, 'final');
        } catch { val = null; }
      }
    }
    valueMap.set(run.id, val);
  }

  const runById = new Map(runs.map(r => [r.id, r]));
  const nodeMap = new Map<string, RunTreeNode>();
  for (const run of runs) {
    const val = valueMap.get(run.id) ?? null;
    const parent = run.parent_run_id ? runById.get(run.parent_run_id) : undefined;
    const sameBasis = parent &&
      (parent.protocol_epoch ?? 1) === (run.protocol_epoch ?? 1) &&
      parent.spec.metric === run.spec.metric &&
      parent.spec.direction === run.spec.direction;
    const parentVal = sameBasis ? (valueMap.get(parent.id) ?? null) : null;
    nodeMap.set(run.id, {
      id: run.id,
      name: run.spec.name,
      study_id: run.study_id,
      parent_run_id: run.parent_run_id ?? null,
      status: run.status,
      protocol_epoch: run.protocol_epoch ?? 1,
      metric: run.spec.metric,
      final_value: val,
      delta_vs_parent: val !== null && parentVal !== null ? val - parentVal : null,
      worktree_branch: run.worktree_branch ?? null,
      diff_stats: run.diff_stats ?? null,
      diagnostics_summary: run.diagnostics ? {
        flags: run.diagnostics.flags,
        wall_time_sec: run.diagnostics.wall_time_sec,
        peak_vram_mib: run.diagnostics.peak_vram_mib,
        steps_per_sec: run.diagnostics.steps_per_sec,
        loss_slope_overall: run.diagnostics.loss_slope_overall,
        train_val_gap: run.diagnostics.train_val_gap,
      } : null,
      children: [],
    });
  }

  const roots: RunTreeNode[] = [];
  for (const node of nodeMap.values()) {
    if (node.parent_run_id && nodeMap.has(node.parent_run_id)) {
      nodeMap.get(node.parent_run_id)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}
