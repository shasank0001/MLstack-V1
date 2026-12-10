import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, now } from './store.js';
import { assertApproval, ingest, metricPoints, metricsPath, readLiveMetrics, runDirectory, runWorkspaceRoot, snapshotSource } from './core.js';
import { captureTrainingEnvironment } from './artifacts.js';
import { assertAutonomousStudyReady, studyBudgetUsage, verifyWorktreeLocks } from './study.js';
import { runOutputDirectories } from './worktree.js';
import { identity, alive } from './process.js';
import {
  TelemetryCollector,
  appendWakeup,
  createIdleTracker,
  evaluateTier1Watchdogs,
  evaluateTier2Watchdogs,
  readOutputBytes,
  readProcessCpuTicks,
  sampleGpuTelemetry,
} from './watchdogs.js';
import { computeAndSaveDiagnostics } from './diagnostics.js';
import { dispatchAsyncSinks } from './telemetry-sink.js';
import { readTail } from './evidence.js';
import type { MetricPoint, Run, Study, WatchdogTrigger } from './types.js';

interface PhaseResult {
  code: number | null;
  signal: string | null;
  error?: string;
  stopReason: string | null;
  watchdogTrigger: WatchdogTrigger | null;
}

async function runPhase(
  store: Store,
  jobId: string,
  run: Run,
  study: Study,
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  handles: [number, number],
  executionStart: number,
  timeoutSeconds: number,
  isEvalPhase: boolean,
  telemetry: TelemetryCollector,
  baselinePoints: MetricPoint[],
): Promise<PhaseResult> {
  let pollTimer: NodeJS.Timeout | undefined;
  let escalation: NodeJS.Timeout | undefined;
  let stopReason: string | null = null;
  let watchdogTrigger: WatchdogTrigger | null = null;

  const dir = runDirectory(store, run.id);
  const stdoutPath = join(dir, 'stdout.log');
  const stderrPath = join(dir, 'stderr.log');
  const jsonlPath = join(dir, 'metrics.jsonl');

  const wdConfig = study.config?.watchdogs;
  const heartbeatIntervalMs = Math.max(2000, Math.min(5000, wdConfig?.heartbeat_interval_ms ?? 2500));
  const idleTracker = createIdleTracker(executionStart);
  const isPython = /^python(?:\d+(?:\.\d+)*)?$/.test((command[0] ?? '').split('/').at(-1) ?? '');
  let lastHeartbeatMs = Date.now();
  let lastWatchdogCheckMs = Date.now();

  const child = spawn(command[0]!, command.slice(1), {
    cwd,
    detached: true,
    stdio: ['ignore', handles[0], handles[1]],
    env,
  });
  let childRef = child.pid ? identity(child.pid) : null;
  const stop = (reason: string, trigger: WatchdogTrigger | null = null) => {
    if (stopReason) return;
    stopReason = reason;
    watchdogTrigger = trigger;
    if (trigger) {
      try {
        store.event('watchdog.triggered', jobId, { run_id: run.id, ...trigger });
        appendWakeup(store.state, { event: 'watchdog.triggered', run_id: run.id, job_id: jobId, ...trigger });
      } catch { /* Best-effort watchdog event logging. */ }
    }
    if (child.pid && alive(childRef)) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* Already exited. */ }
      escalation = setTimeout(() => {
        try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* Group exited. */ }
      }, 1500);
    }
  };
  const onTerm = () => stop('Supervisor received termination signal');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onTerm);

  try {
    const result = await new Promise<{ code: number | null; signal: string | null; error?: string }>(resolve => {
      child.once('error', error => resolve({ code: null, signal: null, error: error.message }));
      child.once('spawn', () => {
        childRef = identity(child.pid!);
        store.transaction(() => {
          const active = store.job(jobId);
          active.child = childRef;
          active.status = 'running';
          if (!active.started_at) active.started_at = now();
          active.heartbeat_at = now();
          store.putJob(active);
          store.event(isEvalPhase ? 'job.eval_started' : 'job.started', jobId, { child: childRef });
        });
      });
      child.once('close', (code, signal) => resolve({ code, signal }));

      // Check cancel/wall-time every 500ms (read-only), write SQLite heartbeat + sample telemetry every 2-5s.
      pollTimer = setInterval(() => {
        try {
          const nowMs = Date.now();
          const elapsedSec = (nowMs - executionStart) / 1000;
          const active = store.job(jobId);
          if (active.cancel_requested) {
            stop('User requested cancellation');
            return;
          }
          if (elapsedSec >= timeoutSeconds) {
            stop('Approved wall-time limit reached', {
              tier: 1,
              code: 'wall_time',
              reason: `Approved wall-time limit reached (${Math.round(elapsedSec)}s >= ${timeoutSeconds}s)`,
              triggered_at: now(),
              evidence: { elapsed_sec: Math.round(elapsedSec), timeout_sec: timeoutSeconds },
            });
            return;
          }

          // Run watchdogs & GPU telemetry on heartbeat cadence (2-5s) to keep WAL contention-free.
          if (nowMs - lastWatchdogCheckMs >= heartbeatIntervalMs) {
            lastWatchdogCheckMs = nowMs;
            const gpuSample = isPython ? sampleGpuTelemetry(600) : null;
            telemetry.record(gpuSample);
            const livePoints = readLiveMetrics(store, run);
            const rawJsonl = existsSync(jsonlPath) ? readFileSync(jsonlPath, 'utf8').slice(-32768) : '';
            const logTail = `${readTail(stdoutPath, 4000).text}\n${readTail(stderrPath, 4000).text}`;
            const cpuTicks = child.pid ? readProcessCpuTicks(child.pid) : null;
            const outputBytes = readOutputBytes([stdoutPath, stderrPath, jsonlPath]);

            const t1 = evaluateTier1Watchdogs({
              elapsedSec,
              timeoutSec: timeoutSeconds,
              nowMs,
              logTail,
              rawMetricsJsonl: rawJsonl,
              gpuSample,
              cpuTicks,
              outputBytes,
              hasStepOne: livePoints.some(p => p.step >= 1),
              idle: idleTracker,
              config: wdConfig,
            });
            if (t1) {
              stop(t1.reason, t1);
              return;
            }

            if (!isEvalPhase) {
              const studyWallSec = study.mode === 'autonomous' ? studyBudgetUsage(store, study.id).total_wall_time_sec : undefined;
              const t2 = evaluateTier2Watchdogs({
                points: livePoints,
                primaryMetric: run.spec.metric,
                direction: run.spec.direction,
                baselinePoints,
                studyWallTimeSec: studyWallSec,
                maxTotalWallTimeSec: study.config?.max_total_wall_time_sec,
                config: wdConfig,
              });
              if (t2) {
                stop(t2.reason, t2);
                return;
              }
            }

            if (nowMs - lastHeartbeatMs >= heartbeatIntervalMs) {
              lastHeartbeatMs = nowMs;
              const summary = telemetry.summary(livePoints, elapsedSec);
              store.transaction(() => {
                const current = store.job(jobId);
                current.heartbeat_at = now();
                current.telemetry = summary;
                store.putJob(current);
              });
            }
          }
        } catch (error) { console.error(error); stop('Supervisor state failure'); }
      }, 500);
    });
    if (pollTimer) clearInterval(pollTimer);
    if (escalation) await new Promise(resolve => setTimeout(resolve, 1600));
    return { ...result, stopReason, watchdogTrigger };
  } finally {
    if (pollTimer) clearInterval(pollTimer);
    if (escalation) clearTimeout(escalation);
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onTerm);
  }
}

async function main() {
  const [root, jobId] = process.argv.slice(2);
  if (!root || !jobId) throw new Error('worker requires project and job ID');
  const store = new Store(root);
  const claimed = store.transaction(() => {
    const job = store.job(jobId);
    if (job.status !== 'queued') return false;
    job.status = 'starting'; job.worker = identity(process.pid); job.heartbeat_at = now();
    store.putJob(job); store.event('job.claimed', job.id, {}); return true;
  });
  if (!claimed) { store.close(); return; }
  const job = store.job(jobId); const run = store.run(job.run_id);
  const study = store.study(run.study_id);
  const execCwd = runWorkspaceRoot(store, run);
  const handles: number[] = [];
  const telemetry = new TelemetryCollector();

  // Load baseline points if opt-in baseline pruning is enabled.
  let baselinePoints: MetricPoint[] = [];
  if (study.config?.watchdogs?.enable_baseline_pruning) {
    const baseId = run.parent_run_id ?? study.root_run_id;
    if (baseId) {
      try {
        const baseRun = store.run(baseId);
        if (baseRun.ingestion === 'complete') baselinePoints = metricPoints(store, baseRun);
      } catch { /* Baseline unavailable. */ }
    }
  }

  const verifyPreLaunch = () => {
    if (study.mode === 'autonomous') {
      const freshStudy = store.study(run.study_id);
      assertAutonomousStudyReady(store, freshStudy);
      verifyWorktreeLocks(freshStudy, execCwd);
    } else {
      assertApproval(store, run);
    }
  };

  let executionStart = Date.now();
  try {
    verifyPreLaunch();
    snapshotSource(store, run);
    verifyPreLaunch();
    const output = metricsPath(store, run);
    if (existsSync(output)) throw new Error('Metrics output appeared before launch; refusing stale evidence');
    mkdirSync(dirname(output), { recursive: true });
    const dir = runDirectory(store, run.id);
    const { outputsDir, checkpointsDir } = runOutputDirectories(store, run.id);
    const jsonlPath = join(dir, 'metrics.jsonl');
    handles.push(openSync(join(dir, 'stdout.log'), 'a', 0o600), openSync(join(dir, 'stderr.log'), 'a', 0o600));
    if (store.job(jobId).cancel_requested) throw new Error('Cancelled before process launch');
    executionStart = Date.now();
    writeFileSync(join(dir, 'environment.json'), JSON.stringify(captureTrainingEnvironment(run.spec.command, execCwd, Math.min(5000, run.spec.timeout_seconds * 500)), null, 2));
    // The bounded probe is still an execution window: recheck approval/locks and cancellation
    // immediately before starting training, after any source or state changes during it.
    verifyPreLaunch();
    if (store.job(jobId).cancel_requested) throw new Error('Cancelled before process launch');

    const pythonHelperDir = fileURLToPath(new URL('../../python', import.meta.url));
    const existingPyPath = process.env.PYTHONPATH;
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONPATH: existingPyPath ? `${existingPyPath}:${pythonHelperDir}` : pythonHelperDir,
      MLSTACK_RUN_ID: run.id,
      MLSTACK_METRICS_PATH: output,
      MLSTACK_METRICS_JSONL_PATH: jsonlPath,
      MLSTACK_OUTPUT_DIR: outputsDir,
      MLSTACK_CHECKPOINT_DIR: checkpointsDir,
      MLSTACK_WORKTREE_DIR: execCwd,
    };

    const trainResult = await runPhase(
      store, jobId, run, study, run.spec.command, execCwd, childEnv,
      [handles[0]!, handles[1]!], executionStart, run.spec.timeout_seconds, false, telemetry, baselinePoints,
    );

    let finalResult = trainResult;
    if (!trainResult.stopReason && !trainResult.error && trainResult.code === 0 && run.spec.eval_command?.length) {
      // Two-phase train -> eval: re-verify immutable locks before launching separate eval process.
      if (study.mode === 'autonomous') {
        const freshStudy = store.study(run.study_id);
        verifyWorktreeLocks(freshStudy, execCwd);
      }
      if (store.job(jobId).cancel_requested) {
        finalResult = { code: null, signal: null, stopReason: 'User requested cancellation', watchdogTrigger: null };
      } else {
        finalResult = await runPhase(
          store, jobId, run, study, run.spec.eval_command, execCwd, childEnv,
          [handles[0]!, handles[1]!], executionStart, run.spec.timeout_seconds, true, telemetry, baselinePoints,
        );
      }
    }

    const wallSec = (Date.now() - executionStart) / 1000;
    const finalTel = telemetry.summary(readLiveMetrics(store, run), wallSec);
    writeFileSync(join(dir, 'telemetry.json'), JSON.stringify(finalTel, null, 2), { mode: 0o600 });

    store.transaction(() => {
      const finished = store.job(jobId);
      finished.finished_at = now();
      finished.exit_code = finalResult.code;
      finished.signal = finalResult.signal;
      finished.reason = finalResult.stopReason || finalResult.error || null;
      finished.status = finalResult.stopReason ? 'terminated' : finalResult.code === 0 ? 'exited' : 'failed';
      finished.telemetry = finalTel;
      finished.watchdog_trigger = finalResult.watchdogTrigger;
      const current = store.run(run.id);
      current.status = finalResult.stopReason ? 'cancelled' : finalResult.code === 0 ? 'completed' : 'failed';
      store.putJob(finished);
      store.put('runs', current);
      store.event('job.exited', jobId, { code: finalResult.code, signal: finalResult.signal, reason: finished.reason, watchdog_trigger: finalResult.watchdogTrigger });
    });
  } catch (error) {
    store.transaction(() => {
      const failed = store.job(jobId); failed.status = failed.cancel_requested ? 'terminated' : 'failed'; failed.finished_at = now();
      failed.reason = error instanceof Error ? error.message : String(error);
      const current = store.run(run.id); current.status = failed.cancel_requested ? 'cancelled' : 'failed';
      store.putJob(failed); store.put('runs', current); store.event('job.failed', jobId, { reason: failed.reason });
    });
  } finally {
    handles.forEach(handle => closeSync(handle));
  }
  ingest(store, run.id);
  const diag = computeAndSaveDiagnostics(store, run.id);
  appendWakeup(store.state, {
    event: 'run.settled',
    run_id: run.id,
    study_id: run.study_id,
    status: store.run(run.id).status,
    flags: diag.flags,
  });
  // Non-blocking async telemetry sink publication (shipping async MLflow first).
  dispatchAsyncSinks(store, run.id);
  store.close();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
