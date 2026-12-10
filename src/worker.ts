import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, now } from './store.js';
import { assertApproval, ingest, metricsPath, runDirectory, runWorkspaceRoot, snapshotSource } from './core.js';
import { captureTrainingEnvironment } from './artifacts.js';
import { assertAutonomousStudyReady, verifyWorktreeLocks } from './study.js';
import { runOutputDirectories } from './worktree.js';
import { identity, alive } from './process.js';
import { syncMlflow } from './mlflow.js';

interface PhaseResult {
  code: number | null;
  signal: string | null;
  error?: string;
  stopReason: string | null;
}

async function runPhase(
  store: Store,
  jobId: string,
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  handles: [number, number],
  executionStart: number,
  timeoutSeconds: number,
  isEvalPhase: boolean,
): Promise<PhaseResult> {
  let timer: NodeJS.Timeout | undefined;
  let escalation: NodeJS.Timeout | undefined;
  let stopReason: string | null = null;
  const child = spawn(command[0]!, command.slice(1), {
    cwd,
    detached: true,
    stdio: ['ignore', handles[0], handles[1]],
    env,
  });
  let childRef = child.pid ? identity(child.pid) : null;
  const stop = (reason: string) => {
    if (stopReason) return;
    stopReason = reason;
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
      timer = setInterval(() => {
        try {
          const active = store.job(jobId);
          if (active.cancel_requested) stop('User requested cancellation');
          else if (Date.now() - executionStart >= timeoutSeconds * 1000) stop('Approved wall-time limit reached');
          store.transaction(() => {
            const current = store.job(jobId);
            current.heartbeat_at = now();
            store.putJob(current);
          });
        } catch (error) { console.error(error); stop('Supervisor state failure'); }
      }, 250);
    });
    if (timer) clearInterval(timer);
    if (escalation) await new Promise(resolve => setTimeout(resolve, 1600));
    return { ...result, stopReason };
  } finally {
    if (timer) clearInterval(timer);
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

  const verifyPreLaunch = () => {
    if (study.mode === 'autonomous') {
      const freshStudy = store.study(run.study_id);
      assertAutonomousStudyReady(store, freshStudy);
      verifyWorktreeLocks(freshStudy, execCwd);
    } else {
      assertApproval(store, run);
    }
  };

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
    const executionStart = Date.now();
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
      store, jobId, run.spec.command, execCwd, childEnv,
      [handles[0]!, handles[1]!], executionStart, run.spec.timeout_seconds, false,
    );

    let finalResult = trainResult;
    if (!trainResult.stopReason && !trainResult.error && trainResult.code === 0 && run.spec.eval_command?.length) {
      // Two-phase train -> eval: re-verify immutable locks before launching separate eval process.
      if (study.mode === 'autonomous') {
        const freshStudy = store.study(run.study_id);
        verifyWorktreeLocks(freshStudy, execCwd);
      }
      if (store.job(jobId).cancel_requested) {
        finalResult = { code: null, signal: null, stopReason: 'User requested cancellation' };
      } else {
        finalResult = await runPhase(
          store, jobId, run.spec.eval_command, execCwd, childEnv,
          [handles[0]!, handles[1]!], executionStart, run.spec.timeout_seconds, true,
        );
      }
    }

    store.transaction(() => {
      const finished = store.job(jobId);
      finished.finished_at = now();
      finished.exit_code = finalResult.code;
      finished.signal = finalResult.signal;
      finished.reason = finalResult.stopReason || finalResult.error || null;
      finished.status = finalResult.stopReason ? 'terminated' : finalResult.code === 0 ? 'exited' : 'failed';
      const current = store.run(run.id);
      current.status = finalResult.stopReason ? 'cancelled' : finalResult.code === 0 ? 'completed' : 'failed';
      store.putJob(finished);
      store.put('runs', current);
      store.event('job.exited', jobId, { code: finalResult.code, signal: finalResult.signal, reason: finished.reason });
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
  await syncMlflow(store, run.id);
  store.close();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
