import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { approve, ingest, metricPoints, parseMetricsJsonl, propose, readLiveMetrics, runDirectory } from '../src/core.js';
import { launch } from '../src/supervisor.js';
import { fixture, spec, settled } from './fixtures.js';

process.env.MLSTACK_PYTHON = '/nonexistent/mlstack-jsonl-tests';

test('parseMetricsJsonl parses single-point and grouped JSONL lines and tolerates partial tails for live reads', () => {
  const raw = [
    JSON.stringify({ name: 'train_loss', value: 0.9, step: 0, timestamp: 1700000000000 }),
    JSON.stringify({ step: 1, metrics: { train_loss: 0.5, val_acc: 0.82 }, timestamp: 1700000001000 }),
    '{"name":"train_loss","value":0.3', // partial line being flushed
  ].join('\n');

  assert.throws(() => parseMetricsJsonl(raw), /Invalid JSONL/);
  const live = parseMetricsJsonl(raw, { toleratePartialTail: true });
  assert.equal(live.metrics.length, 3);
  assert.equal(live.metrics[2]?.name, 'val_acc');
  assert.equal(live.metrics[2]?.value, 0.82);
});

test('ingest merges metrics.jsonl and metrics.json and remains backward-compatible with v0.5 metrics.json', () => {
  const f = fixture();
  try {
    const run = propose(f.store, f.study.id, spec());
    run.status = 'completed';
    f.store.put('runs', run);
    const dir = runDirectory(f.store, run.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'metrics.jsonl'), [
      JSON.stringify({ name: 'train_loss', value: 0.8, step: 1 }),
      JSON.stringify({ name: 'train_loss', value: 0.4, step: 2 }),
    ].join('\n') + '\n');
    writeFileSync(join(dir, 'metrics.json'), JSON.stringify({
      schema_version: 1,
      metrics: [{ name: 'accuracy', value: 0.92, step: 2 }],
    }));

    const live = readLiveMetrics(f.store, run);
    assert.equal(live.length, 2);

    const res = ingest(f.store, run.id);
    assert.equal(res.status, 'complete');
    assert.equal(res.points, 3);
    const all = metricPoints(f.store, f.store.run(run.id));
    assert.equal(all.find(p => p.name === 'accuracy')?.value, 0.92);
    assert.equal(all.filter(p => p.name === 'train_loss').length, 2);
  } finally { f.cleanup(); }
});

test('zero-dependency Python mlstack_log.py streams metrics into managed runs with 3-line onboarding', async () => {
  const f = fixture();
  try {
    const script = [
      'from mlstack_log import log',
      'log(step=0, train_loss=0.95, accuracy=0.51)',
      'log(step=1, train_loss=0.42, accuracy=0.88)',
    ].join('\n');
    const run = propose(f.store, f.study.id, {
      ...spec(),
      command: ['python3', '-c', script],
      timeout_seconds: 15,
    });
    approve(f.store, run.id);
    launch(f.store, run.id);
    const done = await settled(f.store, run.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.ingestion, 'complete');
    const pts = metricPoints(f.store, done);
    assert.equal(pts.length, 4);
    assert.equal(pts.find(p => p.name === 'accuracy' && p.step === 1)?.value, 0.88);
  } finally { f.cleanup(); }
});
