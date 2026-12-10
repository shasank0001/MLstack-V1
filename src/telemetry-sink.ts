import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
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
  const customSinks = defaultSinks.filter(s => s.name !== 'mlflow');
  const hasMlflow = defaultSinks.some(s => s.name === 'mlflow');
  const mlflowMissing = hasMlflow && !!(process.env.MLSTACK_PYTHON && !existsSync(process.env.MLSTACK_PYTHON));

  store.transaction(() => {
    const run = store.run(runId);
    const pending: NonNullable<typeof run.sink_status> = { ...(run.sink_status ?? {}) };
    for (const sink of defaultSinks) {
      if (sink.name === 'mlflow' && mlflowMissing) {
        const msg = `MLflow Python interpreter not found: ${process.env.MLSTACK_PYTHON}`;
        run.mlflow_error = msg;
        pending[sink.name] = { status: 'error', updated_at: now(), error: msg };
      } else {
        pending[sink.name] = { status: 'pending', updated_at: now(), error: null };
      }
    }
    run.sink_status = pending;
    store.put('runs', run);
  });

  // Dispatch custom in-memory sinks asynchronously using a fresh store connection so caller may close its store.
  if (customSinks.length > 0) {
    const root = store.root;
    queueMicrotask(() => {
      let asyncStore: Store | undefined;
      try {
        asyncStore = new Store(root);
        void publishToSinks(asyncStore, runId, customSinks)
          .catch(() => { /* Recorded per-sink. */ })
          .finally(() => asyncStore?.close());
      } catch {
        asyncStore?.close();
      }
    });
  }

  if (!hasMlflow || mlflowMissing) return;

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

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isEntrypoint) {
  const [root, runId] = process.argv.slice(2);
  if (root && runId && existsSync(join(root, '.mlstack', 'ledger.db'))) {
    const store = new Store(root);
    publishToSinks(store, runId)
      .catch(() => { /* Errors are already recorded in sink_status/mlflow_error. */ })
      .finally(() => store.close());
  }
}
