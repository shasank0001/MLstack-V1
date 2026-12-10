import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, now } from './store.js';
import { syncMlflow } from './mlflow.js';

export interface SinkPublishResult {
  sink: string;
  ok: boolean;
  error?: string;
  details?: Record<string, unknown>;
}

/** Pluggable non-blocking telemetry sink interface (v1.0 ships async MLflow; W&B/Trackio in v1.1+). */
export interface TelemetrySink {
  readonly name: string;
  publish(store: Store, runId: string): Promise<SinkPublishResult>;
}

export class MlflowTelemetrySink implements TelemetrySink {
  readonly name = 'mlflow';
  async publish(store: Store, runId: string): Promise<SinkPublishResult> {
    const run = await syncMlflow(store, runId);
    const ok = !run.mlflow_error && !!run.mlflow;
    return {
      sink: this.name,
      ok,
      error: run.mlflow_error ?? undefined,
      details: run.mlflow ? { ...run.mlflow } : undefined,
    };
  }
}

const defaultSinks: TelemetrySink[] = [new MlflowTelemetrySink()];

export function registeredTelemetrySinks(): TelemetrySink[] {
  return [...defaultSinks];
}

export function registerTelemetrySink(sink: TelemetrySink): void {
  const idx = defaultSinks.findIndex(s => s.name === sink.name);
  if (idx >= 0) defaultSinks[idx] = sink;
  else defaultSinks.push(sink);
}

/** Publish a run synchronously through all registered sinks and record per-sink status. */
export async function publishToSinks(
  store: Store,
  runId: string,
  sinks: TelemetrySink[] = defaultSinks,
): Promise<SinkPublishResult[]> {
  const results: SinkPublishResult[] = [];
  for (const sink of sinks) {
    let result: SinkPublishResult;
    try {
      result = await sink.publish(store, runId);
    } catch (error) {
      result = { sink: sink.name, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    results.push(result);
    store.transaction(() => {
      const run = store.run(runId);
      run.sink_status = {
        ...(run.sink_status ?? {}),
        [sink.name]: {
          status: result.ok ? 'synced' : 'error',
          updated_at: now(),
          error: result.error ?? null,
        },
      };
      store.put('runs', run);
      store.event(result.ok ? 'sink.published' : 'sink.error', runId, { sink: sink.name, error: result.error ?? null });
    });
  }
  return results;
}

/**
 * Non-blocking detached dispatch of telemetry sinks so training/eval completion
 * and diagnostics settle immediately without blocking on external sink I/O.
 */
export function dispatchAsyncSinks(store: Store, runId: string): void {
  // Fast-path: if MLSTACK_PYTHON explicitly points to a nonexistent path and only MLflow is registered,
  // avoid spawning a doomed detached Node process.
  if (defaultSinks.length === 1 && defaultSinks[0]?.name === 'mlflow' &&
      process.env.MLSTACK_PYTHON && !existsSync(process.env.MLSTACK_PYTHON)) {
    store.transaction(() => {
      const run = store.run(runId);
      run.mlflow_error = `MLflow Python interpreter not found: ${process.env.MLSTACK_PYTHON}`;
      run.sink_status = {
        ...(run.sink_status ?? {}),
        mlflow: { status: 'error', updated_at: now(), error: run.mlflow_error },
      };
      store.put('runs', run);
    });
    return;
  }

  store.transaction(() => {
    const run = store.run(runId);
    const pending: NonNullable<typeof run.sink_status> = { ...(run.sink_status ?? {}) };
    for (const sink of defaultSinks) {
      pending[sink.name] = { status: 'pending', updated_at: now(), error: null };
    }
    run.sink_status = pending;
    store.put('runs', run);
  });

  const runnerScript = fileURLToPath(new URL('./telemetry-sink.js', import.meta.url));
  const child = spawn(process.execPath, [runnerScript, store.root, runId], {
    detached: true,
    stdio: 'ignore',
    cwd: store.root,
  });
  child.on('error', error => {
    try {
      store.transaction(() => {
        const run = store.run(runId);
        const msg = `Async sink spawn failed: ${error.message}`;
        run.sink_status = {
          ...(run.sink_status ?? {}),
          mlflow: { status: 'error', updated_at: now(), error: msg },
        };
        store.put('runs', run);
      });
    } catch { /* Store may already be closed. */ }
  });
  child.unref();
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  const [root, runId] = process.argv.slice(2);
  if (root && runId && existsSync(join(root, '.mlstack', 'ledger.db'))) {
    const store = new Store(root);
    publishToSinks(store, runId)
      .catch(() => { /* Errors are already recorded in sink_status/mlflow_error. */ })
      .finally(() => store.close());
  }
}
