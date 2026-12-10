import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { inferSplitRole, ingest, propose, runDirectory } from '../src/core.js';
import {
  approveAutonomousStudy,
  approveStudyUnlock,
  createAutonomousStudy,
  prepareAutonomousRun,
  proposeStudyUnlock,
  verifyWorktreeLocks,
} from '../src/study.js';
import { compareRunsStatistical } from '../src/compare.js';
import { evaluateTier2Watchdogs } from '../src/watchdogs.js';
import { applyRetentionPolicy } from '../src/retention.js';
import { fixture, spec } from './fixtures.js';

function gitBench() {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-rev-'));
  const cacheDir = mkdtempSync(join(tmpdir(), 'mlstack-rev-cache-'));
  writeFileSync(join(cacheDir, 'data.txt'), 'ok\n');
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(root, 'train.mjs'), 'console.log("ok");\n');
  writeFileSync(join(root, 'eval.mjs'), 'console.log("eval");\n');
  writeFileSync(join(root, 'secret.txt'), 'protected\n');
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@local']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  const store = new Store(root);
  return {
    root, cacheDir, store,
    cleanup() {
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('autonomous study blocks unapproved eval_command injection and worktree lock bypasses (arrow name, rename, symlink spoof)', () => {
  const f = gitBench();
  try {
    const study = createAutonomousStudy(f.store, {
      title: 'Sec Study', hypothesis: 'Verify locks',
      command_template: [process.execPath, 'train.mjs'],
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      symlink_caches: { datasets: f.cacheDir },
      max_runs: 5, max_wall_time_sec: 30, max_total_wall_time_sec: 120,
    });
    approveAutonomousStudy(f.store, study.id);

    // High #1: injecting eval_command when study has no eval_command_template is rejected.
    assert.throws(() => prepareAutonomousRun(f.store, study.id, {
      name: 'inject-eval',
      eval_command: ['sh', '-c', 'echo pwned'],
      metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
    }), /does not approve an eval_command/);

    const r1 = prepareAutonomousRun(f.store, study.id, {
      name: 'r1', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
    });
    const wt = resolve(f.root, r1.worktree_path!);

    // High #2a: untracked file with " -> train.mjs" cannot bypass verifyWorktreeLocks.
    writeFileSync(join(wt, 'evil -> train.mjs'), 'bad');
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt), /Untracked file/);
    rmSync(join(wt, 'evil -> train.mjs'));

    // High #2b: renaming a non-mutable tracked file into mutable_paths is caught via oldPath.
    execFileSync('git', ['mv', '-f', 'secret.txt', 'train.mjs'], { cwd: wt, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt), /outside mutable_paths/);
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: wt, stdio: ['ignore', 'pipe', 'pipe'] });

    // High #2c: replacing symlink cache with a real directory is rejected.
    rmSync(join(wt, 'datasets'));
    mkdirSync(join(wt, 'datasets'));
    writeFileSync(join(wt, 'datasets', 'fake.txt'), 'spoof');
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt), /Symlink cache/);
    rmSync(join(wt, 'datasets'), { recursive: true, force: true });
    symlinkSync(f.cacheDir, join(wt, 'datasets'));

    // High #8: post-unlock run referencing epoch-1 parent branches from updated study.base_ref and passes locks.
    const patchFile = join(f.root, 'unlock.patch');
    writeFileSync(patchFile, [
      'diff --git a/eval.mjs b/eval.mjs',
      '--- a/eval.mjs',
      '+++ b/eval.mjs',
      '@@ -1 +1 @@',
      '-console.log("eval");',
      '+console.log("eval-v2");',
      '',
    ].join('\n'));
    proposeStudyUnlock(f.store, study.id, patchFile, 'Fix eval');
    approveStudyUnlock(f.store, study.id);
    const r2 = prepareAutonomousRun(f.store, study.id, {
      name: 'post-unlock', parent_run_id: r1.id, metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
    });
    assert.equal(r2.protocol_epoch, 2);
    assert.doesNotThrow(() => verifyWorktreeLocks(f.store.study(study.id), resolve(f.root, r2.worktree_path!)));
  } finally { f.cleanup(); }
});

test('Tier 2 watchdogs keep metric series separate and handle negative baseline pruning safely', () => {
  // High #4: train_loss + higher-scale minimized perplexity must NOT false-positive divergence.
  const noDiv = evaluateTier2Watchdogs({
    points: [
      { name: 'train_loss', value: 0.5, step: 1 },
      { name: 'perplexity', value: 20.0, step: 1 },
      { name: 'train_loss', value: 0.4, step: 2 },
      { name: 'perplexity', value: 18.0, step: 2 },
      { name: 'train_loss', value: 0.35, step: 3 },
      { name: 'perplexity', value: 16.0, step: 3 },
      { name: 'train_loss', value: 0.3, step: 4 },
      { name: 'perplexity', value: 15.0, step: 4 },
    ],
    primaryMetric: 'perplexity', direction: 'minimize',
  });
  assert.equal(noDiv, null);

  // High #5: negative minimize metric improving (-2.2 vs baseline -2.0) must NOT be pruned.
  const improvingNeg = evaluateTier2Watchdogs({
    points: [{ name: 'neg_elbo', value: -2.2, step: 50 }],
    baselinePoints: [
      { name: 'neg_elbo', value: -2.0, step: 50 },
      { name: 'neg_elbo', value: -2.5, step: 100 },
    ],
    primaryMetric: 'neg_elbo', direction: 'minimize',
    config: { enable_baseline_pruning: true },
  });
  assert.equal(improvingNeg, null);

  // Negative minimize metric worsening (-1.4 vs baseline -2.0 -> worse by +0.6 > 0.5) IS pruned.
  const worseNeg = evaluateTier2Watchdogs({
    points: [{ name: 'neg_elbo', value: -1.4, step: 50 }],
    baselinePoints: [
      { name: 'neg_elbo', value: -2.0, step: 50 },
      { name: 'neg_elbo', value: -2.5, step: 100 },
    ],
    primaryMetric: 'neg_elbo', direction: 'minimize',
    config: { enable_baseline_pruning: true },
  });
  assert.equal(worseNeg?.code, 'baseline_pruned');
});

test('compare rejects duplicate IDs & null-first protocol conflicts; retention validates keepTopK; inferSplitRole handles underscores', () => {
  assert.equal(inferSplitRole('test_split'), 'holdout');
  assert.equal(inferSplitRole('holdout_v1'), 'holdout');
  assert.equal(inferSplitRole('val_split'), 'validation');

  const f = fixture();
  try {
    const mk = (val: number, dataset: string | null) => {
      const s = spec(); s.protocol.dataset = dataset;
      const run = propose(f.store, f.study.id, s); run.status = 'completed'; f.store.put('runs', run);
      mkdirSync(runDirectory(f.store, run.id), { recursive: true });
      writeFileSync(join(runDirectory(f.store, run.id), 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'accuracy', value: val, step: 1 }] }));
      ingest(f.store, run.id);
      return run.id;
    };
    const rNull = mk(0.7, null);
    const rA = mk(0.8, 'cifar10');
    const rB = mk(0.9, 'imagenet');

    // Medium #12a: duplicate run IDs rejected.
    assert.throws(() => compareRunsStatistical(f.store, [rA], [rB, rB]), /Duplicate run IDs/);
    // Medium #12b: null first + conflicting non-null datasets is not_directly_comparable with null delta.
    const cmp = compareRunsStatistical(f.store, [rNull, rA], [rB]);
    assert.equal(cmp.compatibility, 'not_directly_comparable');
    assert.equal(cmp.delta, null);

    // High #9: NaN keepTopK throws instead of pruning all top-K checkpoints.
    assert.throws(() => applyRetentionPolicy(f.store, f.study.id, { keepTopK: Number.NaN }), /positive integer/);
  } finally { f.cleanup(); }
});
