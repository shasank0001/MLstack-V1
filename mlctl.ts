#!/usr/bin/env node
/**
 * mlctl — Agent-agnostic MLStack execution control plane CLI.
 * Zero LLM / Pi dependencies; read-only commands read `.mlstack/ledger.db` directly in WAL mode.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Store } from './src/store.js';
import { approveWithConfirmation, createStudy, metricPoints, propose, readLiveMetrics, runDirectory } from './src/core.js';
import {
  adoptBaselineRun,
  approveAutonomousStudy,
  approveStudyUnlock,
  completeStudy,
  createAutonomousStudy,
  evaluatePromotionGate,
  findPromotableCandidates,
  prepareAutonomousRun,
  prepareStudyApproval,
  promoteCandidate,
  proposeStudyUnlock,
  rejectStudyUnlock,
  resumeStudy,
  stopStudy,
  studyBudgetUsage,
} from './src/study.js';
import { applyRetentionPolicy } from './src/retention.js';
import { buildStudyStatePacket } from './src/study-driver.js';
import { writeStudyReportHtml } from './src/report.js';
import { listProfiles, loadProfile } from './src/profile.js';
import { inspectDataset } from './src/dataset-inspect.js';
import { buildRunTree, compareRunsStatistical, runMutableDiffVsParent, type AggregationPoint } from './src/compare.js';
import { launch, reconcile, requestCancellation, stopManagedRun } from './src/supervisor.js';
import { publishToSinks, resolveConfiguredSinks } from './src/telemetry-sink.js';
import { readTail } from './src/evidence.js';
import type { Job, Run, Study } from './src/types.js';

function help(): string {
  return `mlctl — MLStack execution control plane CLI (zero LLM/Pi dependencies)

Global flags:
  --json                 Compact single-line JSON output (default: formatted JSON)
  --project <dir>        Project root directory (default: cwd)

Commands (read-only commands read .mlstack/ledger.db directly in WAL mode):
  mlctl init
  mlctl status [--study <id>]
  mlctl reconcile
  mlctl study create --title <t> --hypothesis <h> [--mode interactive|autonomous] [--config <json>] [--root-run <id>]
  mlctl study list
  mlctl study show <study_id>
  mlctl study approve <study_id> [--yes]            (human TTY confirmation required)
  mlctl study adopt-baseline <study_id> --run <run_id>
  mlctl study stop|complete|resume <study_id> [--reason <text>]
  mlctl study propose-unlock <study_id> --patch <file> --reason <text> [--by <author>]
  mlctl study approve-unlock <study_id> [--yes]     (human TTY confirmation required)
  mlctl study reject-unlock <study_id> [--reason <text>]
  mlctl study candidates <study_id>
  mlctl study promote <study_id> --runs <id1,id2,...> [--baseline <id1,...>] [--dry-run]
  mlctl study prune <study_id> [--keep-top-k <k>] [--dry-run]
  mlctl study step <study_id> [--prompt]
  mlctl study report <study_id> [--out <file.html>]
  mlctl profile show [name]
  mlctl profile list
  mlctl dataset inspect <path> [--label <col>] [--no-cache]  (alias: mlctl inspect <path>)
  mlctl run propose --study <study_id> (--spec <file> | --spec-json <json> | --name <n> [--parent <id>] [--seed <int>] [--timeout <sec>] [--artifacts <a,b>])
  mlctl run approve <run_id> [--yes]                (human TTY confirmation required)
  mlctl run launch <run_id>
  mlctl run wait <run_id> [--timeout <sec>]
  mlctl run show <run_id>
  mlctl runs [--study <study_id>] [--status <status>] [--limit <n>]
  mlctl runs tree [--study <study_id>]
  mlctl tree [--study <study_id>]
  mlctl diff <run_id>
  mlctl compare <baseline_id> <candidate_id> [--aggregation final|best|mean] [--seed <int>]
  mlctl compare --baseline <id1,id2,...> --candidate <id3,id4,...> [--aggregation final|best|mean] [--seed <int>]
  mlctl logs <run_id> [--tail <bytes>]
  mlctl cancel <run_id> [--orphan] [--yes]          (--orphan requires human TTY confirmation)
  mlctl sink list | status [<run_id>] | retry <run_id> [--sink <name>]
  mlctl events [--limit <n>] [--since <seq>] [--aggregate <id>] [--type <type>]
`;
}

function required(value: string | undefined, label: string): string {
  if (!value || !value.trim()) throw new Error(`Missing required argument: ${label}`);
  return value;
}

function parseIntFlag(value: string | undefined, label: string, min = 0): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new Error(`${label} must be an integer >= ${min} (got ${value})`);
  }
  return parsed;
}

export interface MlctlOptions {
  confirm?: (message: string) => Promise<boolean>;
}

/**
 * Enforce a human-approval boundary on `study approve`, `study approve-unlock`, and `run approve`.
 * Non-interactive shells (such as external coding agents) fail closed unless an explicit
 * host-provided confirmation callback or `MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL=1` + `--yes` is set.
 */
async function requireHumanApproval(
  message: string,
  yesFlag: boolean,
  confirmOverride?: (message: string) => Promise<boolean>,
): Promise<void> {
  if (confirmOverride) {
    if (!(await confirmOverride(message))) {
      throw new Error('Human approval declined');
    }
    return;
  }
  if (stdin.isTTY && stdout.isTTY) {
    if (yesFlag) return;
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const answer = (await rl.question(`${message}\nType yes to approve: `)).trim().toLowerCase();
      if (answer !== 'yes') throw new Error('Human approval declined');
      return;
    } finally {
      rl.close();
    }
  }
  if (yesFlag && process.env.MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL === '1') {
    return;
  }
  throw new Error(
    'Human approval requires an interactive terminal (TTY). Agents cannot self-approve studies, unlocks, or runs.',
  );
}

export async function runMlctl(argv: string[], options: MlctlOptions = {}): Promise<{ code: number; output: unknown }> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      yes: { type: 'boolean', short: 'y', default: false },
      project: { type: 'string' },
      study: { type: 'string' },
      title: { type: 'string' },
      hypothesis: { type: 'string' },
      mode: { type: 'string' },
      config: { type: 'string' },
      'root-run': { type: 'string' },
      run: { type: 'string' },
      runs: { type: 'string' },
      'keep-top-k': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      prompt: { type: 'boolean', default: false },
      patch: { type: 'string' },
      reason: { type: 'string' },
      by: { type: 'string' },
      spec: { type: 'string' },
      'spec-json': { type: 'string' },
      name: { type: 'string' },
      parent: { type: 'string' },
      'split-digest': { type: 'string' },
      'split-role': { type: 'string' },
      status: { type: 'string' },
      limit: { type: 'string' },
      since: { type: 'string' },
      aggregate: { type: 'string' },
      type: { type: 'string' },
      tail: { type: 'string' },
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      aggregation: { type: 'string' },
      seed: { type: 'string' },
      orphan: { type: 'boolean', default: false },
      label: { type: 'string' },
      'no-cache': { type: 'boolean', default: false },
      timeout: { type: 'string' },
      artifacts: { type: 'string' },
      sink: { type: 'string' },
      out: { type: 'string' },
    },
  });

  const [cmd, sub, arg3] = positionals;
  if (values.help || !cmd || cmd === 'help') {
    return { code: 0, output: { help: help() } };
  }
  if (cmd === 'inspect' || (cmd === 'dataset' && sub === 'inspect')) {
    const targetPath = required(cmd === 'dataset' ? arg3 : sub, '<path>');
    const root = resolve(values.project ?? process.env.MLSTACK_PROJECT ?? process.cwd());
    const result = inspectDataset(targetPath, {
      projectRoot: root,
      labelColumn: values.label,
      noCache: values['no-cache'],
    });
    return { code: 0, output: result };
  }
  if (cmd === 'profile') {
    if (sub === 'list') return { code: 0, output: { profiles: listProfiles() } };
    if (sub === 'show' || !sub) return { code: 0, output: loadProfile(arg3 ?? 'researcher') };
    throw new Error(`Unknown profile subcommand: ${sub}`);
  }

  const root = resolve(values.project ?? process.env.MLSTACK_PROJECT ?? process.cwd());
  const isReadOnlyCommand =
    cmd === 'status' ||
    cmd === 'runs' ||
    cmd === 'tree' ||
    cmd === 'diff' ||
    cmd === 'compare' ||
    cmd === 'logs' ||
    cmd === 'events' ||
    (cmd === 'sink' && (sub === 'list' || sub === 'status')) ||
    (cmd === 'study' && (sub === 'list' || sub === 'show' || sub === 'step' || sub === 'candidates' || sub === 'report' || (sub === 'prune' && values['dry-run']) || (sub === 'promote' && values['dry-run']))) ||
    (cmd === 'run' && (sub === 'show' || sub === 'wait'));

  const store = new Store(root, { readOnly: isReadOnlyCommand });
  try {
    switch (cmd) {
      case 'init': {
        return { code: 0, output: { project: store.project, state_dir: store.state, ledger: store.dbPath } };
      }

      case 'reconcile': {
        const jobs = reconcile(store);
        return { code: 0, output: { reconciled_at: new Date().toISOString(), jobs } };
      }

      case 'status': {
        const studies = store.list<Study>('studies')
          .filter(s => !values.study || s.id === values.study)
          .map(s => ({ ...s, budget_usage: studyBudgetUsage(store, s.id) }));
        const runs = store.list<Run>('runs').filter(r => !values.study || r.study_id === values.study);
        const jobs = store.list<Job>('jobs').filter(j => runs.some(r => r.id === j.run_id));
        return {
          code: 0,
          output: {
            project: store.project,
            read_only_wal: true,
            studies,
            runs_count: runs.length,
            active_runs: runs.filter(r => r.status === 'active').map(r => r.id),
            jobs,
            eval_peeks: store.listEvalPeeks(),
          },
        };
      }

      case 'study': {
        switch (sub) {
          case 'list': {
            const studies = store.list<Study>('studies').map(s => ({ ...s, budget_usage: studyBudgetUsage(store, s.id) }));
            return { code: 0, output: { studies } };
          }
          case 'show': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const study = store.study(studyId);
            return { code: 0, output: { study, budget_usage: studyBudgetUsage(store, studyId) } };
          }
          case 'create': {
            const title = required(values.title, '--title');
            const hypothesis = required(values.hypothesis, '--hypothesis');
            const mode = values.mode ?? (values.config ? 'autonomous' : 'interactive');
            if (mode !== 'interactive' && mode !== 'autonomous') {
              throw new Error(`--mode must be interactive or autonomous (got ${mode})`);
            }
            if (mode === 'autonomous') {
              const cfgPath = required(values.config, '--config');
              const cfg = JSON.parse(readFileSync(resolve(cfgPath), 'utf8'));
              const study = createAutonomousStudy(store, {
                ...cfg,
                title,
                hypothesis,
                ...(values['root-run'] ? { root_run_id: values['root-run'] } : {}),
              });
              return { code: 0, output: { study } };
            }
            const study = createStudy(store, title, hypothesis);
            return { code: 0, output: { study } };
          }
          case 'approve': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const prepared = prepareStudyApproval(store, studyId);
            await requireHumanApproval(prepared.prompt, values.yes, options.confirm);
            return {
              code: 0,
              output: {
                study: approveAutonomousStudy(store, studyId, {
                  expectedImmutableDigest: prepared.immutableDigest,
                  expectedApprovalDigest: prepared.approvalDigest,
                }),
              },
            };
          }
          case 'adopt-baseline': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const runId = required(values.run, '--run');
            return { code: 0, output: { study: adoptBaselineRun(store, studyId, runId) } };
          }
          case 'stop': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: { study: stopStudy(store, studyId, values.reason) } };
          }
          case 'complete': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: { study: completeStudy(store, studyId, values.reason) } };
          }
          case 'resume': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: { study: resumeStudy(store, studyId, values.reason) } };
          }
          case 'candidates': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: { study_id: studyId, candidates: findPromotableCandidates(store, studyId) } };
          }
          case 'propose-unlock': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const patch = required(values.patch, '--patch');
            const reason = required(values.reason, '--reason');
            const study = proposeStudyUnlock(store, studyId, patch, reason, values.by ?? 'cli');
            return { code: 0, output: { study } };
          }
          case 'approve-unlock': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const target = store.study(studyId);
            if (target.status !== 'paused_awaiting_approval' || !target.pending_unlock) {
              throw new Error('Study has no pending unlock proposal to approve');
            }
            const proposal = target.pending_unlock;
            await requireHumanApproval(
              `Approve unlock for study ${studyId} (epoch ${(target.protocol_epoch ?? 1)} -> ${(target.protocol_epoch ?? 1) + 1})?\nReason: ${proposal.reason}\nPatch: ${proposal.patch_path} (sha256: ${proposal.patch_sha256})`,
              values.yes,
              options.confirm,
            );
            return {
              code: 0,
              output: approveStudyUnlock(store, studyId, {
                expectedUnlockId: proposal.id,
                expectedPatchSha256: proposal.patch_sha256,
              }),
            };
          }
          case 'reject-unlock': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            return { code: 0, output: { study: rejectStudyUnlock(store, studyId, values.reason) } };
          }
          case 'promote': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const candIds = required(values.runs, '--runs').split(',').map(s => s.trim()).filter(Boolean);
            const baseIds = values.baseline ? values.baseline.split(',').map(s => s.trim()).filter(Boolean) : undefined;
            if (values['dry-run']) {
              return { code: 0, output: { dry_run: true, gate: evaluatePromotionGate(store, studyId, candIds, baseIds) } };
            }
            return { code: 0, output: promoteCandidate(store, studyId, candIds, baseIds) };
          }
          case 'prune': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const keepTopK = parseIntFlag(values['keep-top-k'], '--keep-top-k', 1);
            return { code: 0, output: applyRetentionPolicy(store, studyId, { keepTopK, dryRun: values['dry-run'] }) };
          }
          case 'step': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const packet = buildStudyStatePacket(store, studyId);
            if (values.prompt) return { code: 0, output: { study_id: studyId, iteration: packet.iteration, can_continue: packet.can_continue, next_action: packet.next_action, prompt: packet.prompt } };
            return { code: 0, output: packet };
          }
          case 'report': {
            const studyId = required(arg3 ?? values.study, '<study_id>');
            const res = writeStudyReportHtml(store, studyId, values.out ? resolve(values.out) : undefined);
            return { code: 0, output: res };
          }
          default:
            throw new Error(`Unknown study subcommand: ${sub ?? '(none)'}`);
        }
      }

      case 'run': {
        switch (sub) {
          case 'propose': {
            const studyId = required(values.study, '--study');
            let specObj: Record<string, unknown>;
            if (values.spec) {
              specObj = JSON.parse(readFileSync(resolve(values.spec), 'utf8')) as Record<string, unknown>;
            } else if (values['spec-json']) {
              specObj = JSON.parse(values['spec-json']) as Record<string, unknown>;
            } else if (values.name) {
              specObj = {
                name: values.name,
                ...(values.parent ? { parent_run_id: values.parent } : {}),
                ...(values.seed !== undefined ? { seed: parseIntFlag(values.seed, '--seed', -2147483648) } : {}),
                ...(values.timeout !== undefined ? { timeout_seconds: parseIntFlag(values.timeout, '--timeout', 1) } : {}),
                ...(values.artifacts ? { artifacts: values.artifacts.split(',').map(s => s.trim()).filter(Boolean) } : {}),
                ...(values['split-digest'] ? { split_digest: values['split-digest'] } : {}),
                ...(values['split-role'] ? { split_role: values['split-role'] } : {}),
              };
            } else {
              throw new Error('Missing required argument: --spec, --spec-json, or --name');
            }
            const study = store.study(studyId);
            const run = study.mode === 'autonomous'
              ? prepareAutonomousRun(store, studyId, specObj as Parameters<typeof prepareAutonomousRun>[2])
              : propose(store, studyId, specObj);
            return { code: 0, output: { run } };
          }
          case 'approve': {
            const runId = required(arg3 ?? values.run, '<run_id>');
            const approved = await approveWithConfirmation(store, runId, async message => {
              try {
                await requireHumanApproval(message, values.yes, options.confirm);
                return true;
              } catch (error) {
                if (error instanceof Error && error.message === 'Human approval declined') return false;
                throw error;
              }
            });
            if (!approved) throw new Error('Human approval declined');
            return { code: 0, output: { run: store.run(runId) } };
          }
          case 'launch': {
            const runId = required(arg3 ?? values.run, '<run_id>');
            const job = launch(store, runId);
            return { code: 0, output: { job, run: store.run(runId) } };
          }
          case 'wait': {
            const runId = required(arg3 ?? values.run, '<run_id>');
            const timeoutSec = Math.min(3600, parseIntFlag(values.timeout, '--timeout', 1) ?? 120);
            const startMs = Date.now();
            const deadline = startMs + timeoutSec * 1000;
            let run = store.run(runId);
            while (Date.now() < deadline) {
              run = store.run(runId);
              const settled = run.status !== 'active' && (run.status === 'proposed' || run.status === 'approved' || run.status === 'unknown' || run.ingestion !== 'pending');
              if (settled) break;
              await new Promise(res => setTimeout(res, 200));
            }
            const job = store.jobFor(runId) ?? null;
            const settled = run.status !== 'active' && (run.status === 'proposed' || run.status === 'approved' || run.status === 'unknown' || run.ingestion !== 'pending');
            return {
              code: settled ? 0 : 2,
              output: {
                run,
                job,
                settled,
                waited_sec: Math.round(((Date.now() - startMs) / 1000) * 100) / 100,
              },
            };
          }
          case 'show': {
            const runId = required(arg3 ?? values.run, '<run_id>');
            const run = store.run(runId);
            const job = store.jobFor(runId) ?? null;
            let metrics: ReturnType<typeof metricPoints> = [];
            let metricError: string | null = null;
            try {
              metrics = run.ingestion === 'complete' ? metricPoints(store, run) : readLiveMetrics(store, run);
            } catch (error) {
              metricError = error instanceof Error ? error.message : String(error);
            }
            return { code: 0, output: { run, job, metrics, ...(metricError ? { metric_error: metricError } : {}), live: run.status === 'active' } };
          }
          default:
            throw new Error(`Unknown run subcommand: ${sub ?? '(none)'}`);
        }
      }

      case 'runs': {
        if (sub === 'tree') {
          const tree = buildRunTree(store, values.study);
          return { code: 0, output: { study_id: values.study ?? null, tree } };
        }
        let runs = store.list<Run>('runs');
        if (values.study) runs = runs.filter(r => r.study_id === values.study);
        if (values.status) runs = runs.filter(r => r.status === values.status);
        const limit = parseIntFlag(values.limit, '--limit', 1) ?? runs.length;
        const sliced = runs.slice(-limit).reverse().map(run => {
          let pts: ReturnType<typeof metricPoints> = [];
          try {
            pts = run.ingestion === 'complete' ? metricPoints(store, run) : readLiveMetrics(store, run);
          } catch { pts = []; }
          const primary = pts.filter(p => p.name === run.spec.metric).sort((a, b) => a.step - b.step).at(-1) ?? null;
          return {
            id: run.id,
            study_id: run.study_id,
            parent_run_id: run.parent_run_id ?? null,
            name: run.spec.name,
            status: run.status,
            protocol_epoch: run.protocol_epoch ?? 1,
            metric: run.spec.metric,
            final_metric: primary,
            worktree_branch: run.worktree_branch ?? null,
            diff_stats: run.diff_stats ?? null,
            ingestion: run.ingestion,
          };
        });
        return { code: 0, output: { total: runs.length, runs: sliced } };
      }

      case 'tree': {
        const tree = buildRunTree(store, values.study);
        return { code: 0, output: { study_id: values.study ?? null, tree } };
      }

      case 'diff': {
        const runId = required(sub ?? values.run, '<run_id>');
        const run = store.run(runId);
        const runDir = runDirectory(store, runId);
        const patchFile = run.diff_stats?.patch_path
          ? resolve(store.root, run.diff_stats.patch_path)
          : join(runDir, 'diff.patch');
        if (!patchFile.startsWith(runDir + sep)) {
          throw new Error('Diff patch path escapes run directory');
        }
        let patch: string | null = null;
        if (existsSync(patchFile)) {
          const size = statSync(patchFile).size;
          patch = size <= 256 * 1024 ? readFileSync(patchFile, 'utf8') : readTail(patchFile, 256 * 1024).text;
        }
        const mutableDiff = runMutableDiffVsParent(store, run);
        return {
          code: 0,
          output: {
            run_id: run.id,
            parent_run_id: run.parent_run_id ?? null,
            worktree_branch: run.worktree_branch ?? null,
            diff_stats: run.diff_stats ?? null,
            mutable_diff: mutableDiff,
            patch,
          },
        };
      }

      case 'compare': {
        let baselineIds: string[] = [];
        let candidateIds: string[] = [];
        if (values.baseline || values.candidate) {
          baselineIds = required(values.baseline, '--baseline').split(',').map(s => s.trim()).filter(Boolean);
          candidateIds = required(values.candidate, '--candidate').split(',').map(s => s.trim()).filter(Boolean);
        } else {
          baselineIds = [required(sub, '<baseline_id>')];
          candidateIds = [required(arg3, '<candidate_id>')];
        }
        const aggregation = (values.aggregation ?? 'final') as AggregationPoint;
        if (!['final', 'best', 'mean'].includes(aggregation)) {
          throw new Error('--aggregation must be final, best, or mean');
        }
        const rngSeed = values.seed !== undefined ? Number(values.seed) : 20261210;
        if (!Number.isInteger(rngSeed)) throw new Error('--seed must be an integer');
        const comparison = compareRunsStatistical(store, baselineIds, candidateIds, { aggregation, rngSeed });
        return { code: 0, output: comparison };
      }

      case 'logs': {
        const runId = required(sub ?? values.run, '<run_id>');
        const run = store.run(runId);
        const tailBytes = Math.min(65536, parseIntFlag(values.tail, '--tail', 256) ?? 6000);
        const dir = runDirectory(store, runId);
        return {
          code: 0,
          output: {
            run_id: runId,
            status: run.status,
            stdout: readTail(join(dir, 'stdout.log'), tailBytes),
            stderr: readTail(join(dir, 'stderr.log'), tailBytes),
            supervisor: readTail(join(dir, 'supervisor.log'), tailBytes),
            ...(run.status === 'active' ? { live_metrics: readLiveMetrics(store, run) } : {}),
          },
        };
      }

      case 'cancel': {
        const runId = required(sub ?? values.run, '<run_id>');
        if (values.orphan) {
          await requireHumanApproval(
            `Stop orphaned managed process group for run ${runId}? Original exit code and termination signal will remain unknown.`,
            values.yes,
            options.confirm,
          );
          const job = await stopManagedRun(store, runId);
          return { code: 0, output: { job } };
        }
        const job = requestCancellation(store, runId);
        return { code: 0, output: { job } };
      }

      case 'sink': {
        if (sub === 'list') {
          const configured = resolveConfiguredSinks(store).map(s => s.name);
          return { code: 0, output: { configured_sinks: configured, supported_builtin_sinks: ['mlflow', 'trackio'] } };
        }
        if (sub === 'status') {
          const runId = arg3 ?? values.run;
          if (runId) {
            const run = store.run(runId);
            return { code: 0, output: { run_id: run.id, sink_status: run.sink_status ?? {}, mlflow: run.mlflow, mlflow_error: run.mlflow_error } };
          }
          const runs = store.list<Run>('runs').slice(-25).reverse().map(r => ({
            run_id: r.id,
            status: r.status,
            sink_status: r.sink_status ?? {},
          }));
          return { code: 0, output: { runs } };
        }
        if (sub === 'retry') {
          const runId = required(arg3 ?? values.run, '<run_id>');
          const configured = resolveConfiguredSinks(store, runId);
          const filtered = values.sink ? configured.filter(s => s.name === values.sink) : configured;
          if (filtered.length === 0) throw new Error(`Sink not configured: ${values.sink ?? '(none)'}`);
          const results = await publishToSinks(store, runId, filtered);
          return { code: results.every(r => r.ok) ? 0 : 1, output: { run_id: runId, results, sink_status: store.run(runId).sink_status ?? {} } };
        }
        throw new Error(`Unknown sink subcommand: ${sub ?? '(none)'}`);
      }

      case 'events': {
        const events = store.events({
          limit: parseIntFlag(values.limit, '--limit', 1) ?? 100,
          since_seq: parseIntFlag(values.since, '--since', 0),
          aggregate_id: values.aggregate,
          type: values.type,
        });
        return { code: 0, output: { count: events.length, events } };
      }

      default:
        throw new Error(`Unknown command: ${cmd}`);
    }
  } finally {
    store.close();
  }
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isEntrypoint) {
  const compact = process.argv.includes('--json');
  runMlctl(process.argv.slice(2))
    .then(({ code, output }) => {
      if (output && typeof output === 'object' && 'help' in output && !compact) {
        console.log((output as { help: string }).help);
      } else {
        console.log(compact ? JSON.stringify(output) : JSON.stringify(output, null, 2));
      }
      process.exitCode = code;
    })
    .catch(error => {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(compact ? JSON.stringify({ error: msg }) : JSON.stringify({ error: msg }, null, 2));
      process.exitCode = 1;
    });
}
