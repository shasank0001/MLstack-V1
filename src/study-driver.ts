import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { Store } from './store.js';
import { finalPrimaryMetric, runDirectory } from './core.js';
import { buildRunTree, type RunTreeNode } from './compare.js';
import { findPromotableCandidates, studyBudgetUsage, type PromotableCandidate } from './study.js';
import { readTail } from './evidence.js';
import { projectPath } from './provenance.js';
import type { EvalPeek, Run, RunDiagnostics, Study } from './types.js';

export type StudyNextAction =
  | 'ready_for_iteration'
  | 'awaiting_active_run'
  | 'paused_awaiting_unlock'
  | 'needs_approval'
  | 'budget_exhausted'
  | 'study_inactive';

export interface StudyStatePacket {
  schema_version: 1;
  iteration: number;
  can_continue: boolean;
  next_action: StudyNextAction;
  next_action_reason: string;
  study: {
    id: string;
    title: string;
    hypothesis: string;
    mode: string;
    status: string;
    protocol_epoch: number;
    root_run_id: string | null;
    base_ref: string | null;
  };
  locks_and_budget: {
    command_template: string[];
    eval_command_template: string[] | null;
    immutable_paths: string[];
    mutable_paths: string[];
    max_runs: number;
    runs_used: number;
    runs_remaining: number;
    max_wall_time_sec: number;
    max_total_wall_time_sec: number;
    wall_time_used_sec: number;
    wall_time_remaining_sec: number;
    promote_after_seeds: number;
  } | null;
  active_run_ids: string[];
  best_run: {
    id: string;
    name: string;
    metric: string;
    value: number;
    protocol_epoch: number;
  } | null;
  latest_run: {
    id: string;
    name: string;
    status: Run['status'];
    protocol_epoch: number;
    final_value: number | null;
    stop_reason: string | null;
    ingestion_error: string | null;
    error_excerpt: string | null;
    diagnostics: RunDiagnostics | null;
    diff_excerpt: string | null;
  } | null;
  runs_tree: RunTreeNode[];
  promotable_candidates: PromotableCandidate[];
  eval_peeks: EvalPeek[];
  research_summary: string | null;
  prompt: string;
}

function readBoundedResearchSummary(root: string, maxBytes: number): string | null {
  try {
    const p = projectPath(root, 'research/summary.md');
    if (!existsSync(p) || lstatSync(p).isSymbolicLink() || !lstatSync(p).isFile()) return null;
    const raw = readFileSync(p, 'utf8');
    return raw.length > maxBytes ? `${raw.slice(0, maxBytes)}\n... [truncated]` : raw;
  } catch {
    return null;
  }
}

function readBoundedDiff(store: Store, run: Run, maxBytes: number): string | null {
  const dir = runDirectory(store, run.id);
  const patchPath = run.diff_stats?.patch_path ? resolve(store.root, run.diff_stats.patch_path) : join(dir, 'diff.patch');
  if (!patchPath.startsWith(dir + sep) || !existsSync(patchPath)) return null;
  const tail = readTail(patchPath, maxBytes);
  return tail.text || null;
}

function readBoundedErrorExcerpt(store: Store, run: Run, maxBytes: number): string | null {
  if (run.status === 'completed' && run.ingestion !== 'error') return null;
  const dir = runDirectory(store, run.id);
  const stderrPath = join(dir, 'stderr.log');
  if (existsSync(stderrPath)) {
    const tail = readTail(stderrPath, maxBytes);
    if (tail.text.trim()) return tail.text.trim();
  }
  const stdoutPath = join(dir, 'stdout.log');
  if (existsSync(stdoutPath)) {
    const tail = readTail(stdoutPath, maxBytes);
    if (tail.text.trim()) return tail.text.trim();
  }
  return null;
}

function renderBoundedRunTree(nodes: RunTreeNode[], maxLines = 30, maxChars = 2400): string {
  const out: string[] = [];
  let chars = 0;
  let truncated = false;
  const walk = (list: RunTreeNode[], depth: number) => {
    for (const node of list) {
      if (out.length >= maxLines || chars >= maxChars) { truncated = true; return; }
      const indent = '  '.repeat(Math.min(depth, 6));
      const val = node.final_value === null ? 'n/a' : String(node.final_value);
      const delta = node.delta_vs_parent === null ? '' : ` delta=${node.delta_vs_parent >= 0 ? '+' : ''}${Math.round(node.delta_vs_parent * 1e6) / 1e6}`;
      const flags = node.diagnostics_summary?.flags.length ? ` flags=[${node.diagnostics_summary.flags.join(',')}]` : '';
      const line = `${indent}- ${node.id} (${node.name}) status=${node.status} epoch=${node.protocol_epoch} ${node.metric}=${val}${delta}${flags}`;
      out.push(line);
      chars += line.length + 1;
      if (node.children.length > 0) walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  if (truncated) out.push('... [runs_tree truncated]');
  return out.join('\n');
}

function truncatePromptBlock(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... [truncated]` : text;
}

export function renderFreshTurnPrompt(packet: Omit<StudyStatePacket, 'prompt'>): string {
  const lines: string[] = [
    `# Autonomous Study Iteration #${packet.iteration} (${packet.study.id})`,
    `Goal: ${packet.study.title} — ${packet.study.hypothesis}`,
    `State: ${packet.next_action} (${packet.next_action_reason}) | Epoch: ${packet.study.protocol_epoch} | Parent root: ${packet.study.root_run_id ?? 'none'}`,
  ];
  if (packet.locks_and_budget) {
    const b = packet.locks_and_budget;
    lines.push(
      `Budget: ${b.runs_remaining}/${b.max_runs} runs left, ${Math.round(b.wall_time_remaining_sec)}s/${b.max_total_wall_time_sec}s total wall time left (max ${b.max_wall_time_sec}s/run)`,
      `Locks: mutable=[${b.mutable_paths.join(', ')}] | immutable=[${b.immutable_paths.join(', ')}] | command=${JSON.stringify(b.command_template)}`,
    );
  }
  if (packet.best_run) {
    lines.push(`Current best (epoch ${packet.best_run.protocol_epoch}): ${packet.best_run.id} (${packet.best_run.name}) ${packet.best_run.metric}=${packet.best_run.value}`);
  }
  if (packet.promotable_candidates.length > 0) {
    const top = packet.promotable_candidates[0]!;
    const deltaStr = top.delta === null ? '' : ` delta=${top.delta >= 0 ? '+' : ''}${top.delta}`;
    lines.push(
      `READY TO PROMOTE: ${top.representative_name} (${top.run_ids.join(', ')}) has ${top.observed_distinct_seeds}/${top.required_seeds} confirmed seeds (mean ${top.metric}=${top.mean_value}${deltaStr}). Run \`mlctl study promote ${packet.study.id} --runs ${top.run_ids.join(',')} --json\`.`,
    );
  } else if (
    packet.best_run &&
    packet.locks_and_budget &&
    packet.locks_and_budget.promote_after_seeds > 1 &&
    packet.best_run.id !== packet.study.root_run_id &&
    packet.locks_and_budget.runs_remaining <= packet.locks_and_budget.promote_after_seeds - 1
  ) {
    lines.push(
      `PROMOTION PRIORITY: Best run ${packet.best_run.id} is not yet promoted and only ${packet.locks_and_budget.runs_remaining} run(s) remain (promote_after_seeds=${packet.locks_and_budget.promote_after_seeds}). Reserve remaining slot(s) to run distinct seed(s) with identical code and call \`mlctl study promote\`.`,
    );
  }
  if (packet.latest_run) {
    const lr = packet.latest_run;
    const flags = lr.diagnostics?.flags.length ? ` flags=[${lr.diagnostics.flags.join(',')}]` : '';
    const stopStr = lr.stop_reason ? ` reason=${JSON.stringify(lr.stop_reason)}` : '';
    const ingErrStr = lr.ingestion_error ? ` ingestion_error=${JSON.stringify(lr.ingestion_error)}` : '';
    lines.push(`Latest run: ${lr.id} (${lr.name}) status=${lr.status} value=${lr.final_value ?? 'n/a'}${flags}${stopStr}${ingErrStr}`);
  }
  if (packet.eval_peeks.length > 0) {
    lines.push(`Eval peeks: ${packet.eval_peeks.map(p => `${p.dataset_version}/${p.split_role}=${p.peek_count}`).join(', ')}`);
  }
  if (packet.runs_tree.length > 0) {
    lines.push('', '## runs_tree', renderBoundedRunTree(packet.runs_tree));
  }
  if (packet.latest_run?.diagnostics) {
    const d = packet.latest_run.diagnostics;
    lines.push(
      '',
      '## latest_run.diagnostics',
      JSON.stringify({
        loss_metric: d.loss_metric,
        loss_slope_overall: d.loss_slope_overall,
        loss_slope_early: d.loss_slope_early,
        loss_slope_late: d.loss_slope_late,
        ...(d.primary_metric ? { primary_metric: d.primary_metric, primary_metric_slope_overall: d.primary_metric_slope_overall } : {}),
        train_val_gap: d.train_val_gap,
        total_steps: d.total_steps,
        steps_per_sec: d.steps_per_sec,
        wall_time_sec: d.wall_time_sec,
        peak_vram_mib: d.peak_vram_mib,
        mean_gpu_util_pct: d.mean_gpu_util_pct,
        watchdog_trigger: d.watchdog_trigger,
        flags: d.flags,
      }),
    );
  }
  if (packet.latest_run?.error_excerpt) {
    lines.push('', '## latest_run.error_excerpt', '```text', truncatePromptBlock(packet.latest_run.error_excerpt, 1500), '```');
  }
  if (packet.latest_run?.diff_excerpt) {
    lines.push('', '## latest_run.diff_excerpt', '```diff', truncatePromptBlock(packet.latest_run.diff_excerpt, 2400), '```');
  }
  if (packet.research_summary) {
    lines.push('', '## research_summary', truncatePromptBlock(packet.research_summary, 2400));
  }
  lines.push(
    '',
    'Instructions (fresh context turn — do not rely on prior chat history):',
    '1. Inspect `runs_tree`, `latest_run.diagnostics`, `latest_run.diff_excerpt`, and `research_summary` in this packet.',
    '2. Form ONE focused, falsifiable hypothesis modifying only `mutable_paths`.',
    '3. Propose via `mlctl run propose --study <id> --name <n> --parent <id> --seed <int> --json` (or `--spec <file>` / `--spec-json <json>`), edit only `mutable_paths` inside the returned worktree, and launch via `mlctl run launch <run_id> --json`.',
    '4. Update `research/summary.md` concisely with the hypothesis and run ID. Never touch `immutable_paths` directly; use `mlctl study propose-unlock` if the evaluator/protocol itself is broken.',
  );
  return lines.join('\n');
}

/**
 * Build a bounded, context-resetting per-iteration state packet for an autonomous (or interactive) study.
 * Designed so iteration #25 stays as sharp and token-bounded as iteration #1 across Pi, Claude Code, and Codex.
 */
export function buildStudyStatePacket(
  store: Store,
  studyId: string,
  options: { maxDiffBytes?: number; maxSummaryBytes?: number } = {},
): StudyStatePacket {
  const study: Study = store.study(studyId);
  const currentEpoch = study.protocol_epoch ?? 1;
  const maxDiffBytes = options.maxDiffBytes ?? 4000;
  const maxSummaryBytes = options.maxSummaryBytes ?? 4000;

  const studyRuns = store.list<Run>('runs').filter(r => r.study_id === studyId);
  const activeRunIds = studyRuns.filter(r => r.status === 'active').map(r => r.id);
  const usage = studyBudgetUsage(store, studyId);

  let locksAndBudget: StudyStatePacket['locks_and_budget'] = null;
  if (study.mode === 'autonomous' && study.config) {
    const c = study.config;
    locksAndBudget = {
      command_template: c.command_template,
      eval_command_template: c.eval_command_template ?? null,
      immutable_paths: c.immutable_paths,
      mutable_paths: c.mutable_paths,
      max_runs: c.max_runs,
      runs_used: usage.runs_used,
      runs_remaining: Math.max(0, c.max_runs - usage.runs_used),
      max_wall_time_sec: c.max_wall_time_sec,
      max_total_wall_time_sec: c.max_total_wall_time_sec,
      wall_time_used_sec: usage.total_wall_time_sec,
      wall_time_remaining_sec: Math.max(0, Math.round((c.max_total_wall_time_sec - usage.total_wall_time_sec) * 100) / 100),
      promote_after_seeds: c.promote_after_seeds ?? 1,
    };
  }

  let nextAction: StudyNextAction = 'ready_for_iteration';
  let nextReason = 'Ready for next hypothesis and run proposal.';
  if (study.status === 'paused_awaiting_approval') {
    nextAction = 'paused_awaiting_unlock';
    nextReason = `Paused awaiting human unlock approval (${study.pending_unlock?.reason ?? 'unlock pending'}).`;
  } else if (study.status && study.status !== 'active') {
    nextAction = 'study_inactive';
    nextReason = `Study status is ${study.status}.`;
  } else if (study.mode === 'autonomous' && (!study.config?.approved_at || !study.config.approval_digest)) {
    nextAction = 'needs_approval';
    nextReason = 'Autonomous study requires study-level approval (`mlctl study approve`).';
  } else if (activeRunIds.length > 0) {
    nextAction = 'awaiting_active_run';
    nextReason = `Active run(s) still running: ${activeRunIds.join(', ')}.`;
  } else if (locksAndBudget && (locksAndBudget.runs_remaining <= 0 || locksAndBudget.wall_time_remaining_sec <= 0)) {
    nextAction = 'budget_exhausted';
    nextReason = `Study budget exhausted (runs_remaining=${locksAndBudget.runs_remaining}, wall_time_remaining_sec=${locksAndBudget.wall_time_remaining_sec}).`;
  }

  // Find best completed run in current protocol_epoch on a consistent (metric, direction) basis.
  const epochCompletedAll = studyRuns
    .filter(r => r.status === 'completed' && (r.protocol_epoch ?? 1) === currentEpoch)
    .map(r => ({ run: r, val: finalPrimaryMetric(store, r) }))
    .filter((x): x is { run: Run; val: number } => x.val !== null);
  let bestRun: StudyStatePacket['best_run'] = null;
  if (epochCompletedAll.length > 0) {
    const targetMetric = study.config?.metric ?? epochCompletedAll.at(-1)!.run.spec.metric;
    const targetDir = study.config?.direction ?? epochCompletedAll.at(-1)!.run.spec.direction;
    const epochCompleted = epochCompletedAll.filter(
      x => x.run.spec.metric === targetMetric && x.run.spec.direction === targetDir,
    );
    if (epochCompleted.length > 0) {
      epochCompleted.sort((a, b) => (targetDir === 'maximize' ? b.val - a.val : a.val - b.val));
      const top = epochCompleted[0]!;
      bestRun = {
        id: top.run.id,
        name: top.run.spec.name,
        metric: top.run.spec.metric,
        value: top.val,
        protocol_epoch: top.run.protocol_epoch ?? 1,
      };
    }
  }

  const latest = studyRuns.at(-1) ?? null;
  const latestJob = latest ? store.jobFor(latest.id) : undefined;
  const latestRun: StudyStatePacket['latest_run'] = latest ? {
    id: latest.id,
    name: latest.spec.name,
    status: latest.status,
    protocol_epoch: latest.protocol_epoch ?? 1,
    final_value: finalPrimaryMetric(store, latest),
    stop_reason: latestJob?.reason ?? null,
    ingestion_error: latest.ingestion_error ?? null,
    error_excerpt: readBoundedErrorExcerpt(store, latest, 1500),
    diagnostics: latest.diagnostics ?? null,
    diff_excerpt: readBoundedDiff(store, latest, maxDiffBytes),
  } : null;

  const basePacket: Omit<StudyStatePacket, 'prompt'> = {
    schema_version: 1,
    iteration: usage.runs_used + 1,
    can_continue: nextAction === 'ready_for_iteration',
    next_action: nextAction,
    next_action_reason: nextReason,
    study: {
      id: study.id,
      title: study.title,
      hypothesis: study.hypothesis,
      mode: study.mode ?? 'interactive',
      status: study.status ?? 'active',
      protocol_epoch: currentEpoch,
      root_run_id: study.root_run_id ?? null,
      base_ref: study.base_ref ?? null,
    },
    locks_and_budget: locksAndBudget,
    active_run_ids: activeRunIds,
    best_run: bestRun,
    latest_run: latestRun,
    runs_tree: buildRunTree(store, studyId),
    promotable_candidates: findPromotableCandidates(store, studyId),
    eval_peeks: store.listEvalPeeks(),
    research_summary: readBoundedResearchSummary(store.root, maxSummaryBytes),
  };

  return {
    ...basePacket,
    prompt: renderFreshTurnPrompt(basePacket),
  };
}

/** Format a human-readable confirmation prompt for reviewing a pending unlock patch (Pi modal / CLI). */
export function formatUnlockReviewPrompt(store: Store, study: Study, maxPatchBytes = 4000): string {
  if (study.status !== 'paused_awaiting_approval' || !study.pending_unlock) {
    throw new Error('Study has no pending unlock proposal to review');
  }
  const proposal = study.pending_unlock;
  const oldEpoch = study.protocol_epoch ?? 1;
  const patchAbs = resolve(store.root, proposal.patch_path);
  const preview = existsSync(patchAbs) ? readTail(patchAbs, maxPatchBytes).text : '(patch file missing)';
  return [
    `Approve immutable_paths unlock for study ${study.id} (${study.title})?`,
    `Protocol epoch bump: ${oldEpoch} -> ${oldEpoch + 1} (pre-fix vs post-fix runs become not_directly_comparable)`,
    `Reason: ${proposal.reason}`,
    `Proposed by: ${proposal.proposed_by} at ${proposal.proposed_at}`,
    `Patch: ${proposal.patch_path} (sha256: ${proposal.patch_sha256})`,
    '',
    'Patch preview:',
    preview,
  ].join('\n');
}

export interface AutonomousLoopResult {
  study_id: string;
  iterations_executed: number;
  stopped_reason: StudyNextAction | 'max_iterations_reached';
  packets: StudyStatePacket[];
  final_packet: StudyStatePacket;
}

/**
 * Context-resetting outer autonomous study loop.
 * Builds a fresh bounded state packet on every iteration and invokes `runIteration(packet)`
 * with zero carried-over chat history, stopping automatically on approval/unlock/budget gates.
 */
export async function runAutonomousStudyLoop(
  store: Store,
  studyId: string,
  options: {
    maxIterations?: number;
    runIteration: (packet: StudyStatePacket) => Promise<void>;
    waitForActiveRuns?: (activeRunIds: string[]) => Promise<void>;
  },
): Promise<AutonomousLoopResult> {
  const initial = buildStudyStatePacket(store, studyId);
  const maxIter = Math.max(1, Math.min(100, options.maxIterations ?? initial.locks_and_budget?.runs_remaining ?? 10));
  const packets: StudyStatePacket[] = [];
  let executed = 0;

  while (executed < maxIter) {
    let packet = buildStudyStatePacket(store, studyId);
    if (packet.next_action === 'awaiting_active_run' && options.waitForActiveRuns && packet.active_run_ids.length > 0) {
      await options.waitForActiveRuns(packet.active_run_ids);
      packet = buildStudyStatePacket(store, studyId);
    }
    packets.push(packet);
    if (!packet.can_continue) {
      return {
        study_id: studyId,
        iterations_executed: executed,
        stopped_reason: packet.next_action,
        packets,
        final_packet: packet,
      };
    }
    await options.runIteration(packet);
    executed += 1;
    if (options.waitForActiveRuns) {
      const after = buildStudyStatePacket(store, studyId);
      if (after.next_action === 'awaiting_active_run' && after.active_run_ids.length > 0) {
        await options.waitForActiveRuns(after.active_run_ids);
      }
    }
  }

  const finalPacket = buildStudyStatePacket(store, studyId);
  return {
    study_id: studyId,
    iterations_executed: executed,
    stopped_reason: finalPacket.can_continue ? 'max_iterations_reached' : finalPacket.next_action,
    packets,
    final_packet: finalPacket,
  };
}
