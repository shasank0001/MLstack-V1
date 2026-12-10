import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { ingest, runDirectory } from '../src/core.js';
import { approveAutonomousStudy, createAutonomousStudy, prepareAutonomousRun, proposeStudyUnlock } from '../src/study.js';
import { computeAndSaveDiagnostics } from '../src/diagnostics.js';
import { buildStudyStatePacket } from '../src/study-driver.js';
import { loadResearcherProfile } from '../src/profile.js';
import { appendWakeup } from '../src/watchdogs.js';
import { currentWakeupOffset, formatWakeupNotification, readNewWakeups } from '../src/wakeups.js';
import { createWorkbenchExtension } from '../src/terminal-ui.js';
import { runMlctl } from '../mlctl.js';
import { fixture } from './fixtures.js';

test('mlctl study step produces bounded fresh-turn state packets across needs_approval, ready, paused, and budget_exhausted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-v08-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("train");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    mkdirSync(join(root, 'research'), { recursive: true });
    writeFileSync(join(root, 'research', 'summary.md'), '# Summary\nBaseline achieved 0.72.\n');
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@local']);
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Study Driver', hypothesis: 'Tune LR',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
        max_runs: 1, max_wall_time_sec: 30, max_total_wall_time_sec: 120,
      });

      // 1. Before approval -> needs_approval
      const p0 = buildStudyStatePacket(store, study.id);
      assert.equal(p0.can_continue, false);
      assert.equal(p0.next_action, 'needs_approval');
      assert.match(p0.research_summary ?? '', /Baseline achieved 0\.72/);

      // 2. After approval -> ready_for_iteration via mlctl study step
      approveAutonomousStudy(store, study.id);
      const stepRes = (await runMlctl(['study', 'step', study.id, '--project', root])).output as ReturnType<typeof buildStudyStatePacket>;
      assert.equal(stepRes.can_continue, true);
      assert.equal(stepRes.next_action, 'ready_for_iteration');
      assert.equal(stepRes.iteration, 1);
      assert.equal(stepRes.locks_and_budget?.runs_remaining, 1);
      assert.match(stepRes.prompt, /Autonomous Study Iteration #1/);

      // --prompt flag returns compact prompt-focused payload
      const promptRes = (await runMlctl(['study', 'step', study.id, '--project', root, '--prompt'])).output as { prompt: string; can_continue: boolean };
      assert.equal(promptRes.can_continue, true);
      assert.match(promptRes.prompt, /mutable=\[train\.mjs\]/);

      // 3. Complete the single allowed run -> budget_exhausted, with latest_run diagnostics + diff
      const run = prepareAutonomousRun(store, study.id, {
        name: 'r1', metric: 'val_acc', direction: 'maximize',
        protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
      });
      const dir = runDirectory(store, run.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'diff.patch'), '--- a/train.mjs\n+++ b/train.mjs\n@@ -1 +1 @@\n-old\n+new\n');
      writeFileSync(join(dir, 'metrics.json'), JSON.stringify({
        schema_version: 1,
        metrics: [
          { name: 'train_loss', value: 0.9, step: 1 },
          { name: 'train_loss', value: 0.4, step: 2 },
          { name: 'val_acc', value: 0.84, step: 2 },
        ],
      }));
      run.status = 'completed';
      store.put('runs', run);
      ingest(store, run.id);
      computeAndSaveDiagnostics(store, run.id);

      const exhausted = buildStudyStatePacket(store, study.id);
      assert.equal(exhausted.can_continue, false);
      assert.equal(exhausted.next_action, 'budget_exhausted');
      assert.equal(exhausted.best_run?.id, run.id);
      assert.equal(exhausted.best_run?.value, 0.84);
      assert.ok(exhausted.latest_run?.diagnostics?.flags.includes('loss_decreasing'));
      assert.match(exhausted.latest_run?.diff_excerpt ?? '', /\+new/);

      // 4. Unlock proposal -> paused_awaiting_unlock
      const patchFile = join(root, 'u.patch');
      writeFileSync(patchFile, 'diff --git a/eval.mjs b/eval.mjs\n');
      proposeStudyUnlock(store, study.id, patchFile, 'Fix eval');
      const paused = buildStudyStatePacket(store, study.id);
      assert.equal(paused.can_continue, false);
      assert.equal(paused.next_action, 'paused_awaiting_unlock');
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('bundled Researcher profile loads profile.yaml, SKILL.md, and AGENTS.md shim via API and mlctl', async () => {
  const profile = loadResearcherProfile();
  assert.equal(profile.name, 'researcher');
  assert.match(profile.profile_yaml, /mlctl study step/);
  assert.match(profile.profile_yaml, /diagnostics_json/);
  assert.match(profile.skill_md, /runs_tree/);
  assert.match(profile.agents_shim, /mlctl study propose-unlock/);

  const viaCli = (await runMlctl(['profile', 'show'])).output as typeof profile;
  assert.equal(viaCli.name, 'researcher');
  assert.equal(viaCli.profile_yaml, profile.profile_yaml);
});

test('wakeups.jsonl tailing delivers compact watchdog and run-completion notifications once in Pi Terminal UI', async () => {
  const f = fixture();
  try {
    const startOffset = currentWakeupOffset(f.store.state);
    assert.equal(startOffset, 0);

    // Wire mock Pi extension harness to test wakeup delivery without triggering model turns.
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const notifications: { text: string; level: string }[] = [];
    const sentMessages: unknown[] = [];
    const mockPi = {
      on: (event: string, fn: (...args: unknown[]) => unknown) => { handlers.set(event, fn); },
      registerCommand: () => {},
      sendMessage: (msg: unknown) => { sentMessages.push(msg); },
      sendUserMessage: () => { throw new Error('Wakeups must never trigger a model turn'); },
    };
    const mockCtx = {
      hasUI: true,
      ui: {
        confirm: async () => false,
        setStatus: () => {},
        notify: (text: string, level: string) => { notifications.push({ text, level }); },
        setTitle: () => {},
        setHeader: () => {},
        setWidget: () => {},
      },
      shutdown: () => {},
    };

    const ext = createWorkbenchExtension({
      store: f.store,
      access: { mode: 'discuss' },
      executeCommand: async () => {},
      onConfirmReady: () => {},
      getContext: async () => '',
    });
    ext(mockPi as never);

    // Start session, append a watchdog wakeup and a run.settled wakeup, then trigger bind via tool_call.
    handlers.get('session_start')?.({}, mockCtx);
    appendWakeup(f.store.state, { event: 'watchdog.triggered', tier: 1, code: 'nan_inf', run_id: 'run-test1', reason: 'NaN detected' });
    appendWakeup(f.store.state, { event: 'run.settled', run_id: 'run-test1', status: 'cancelled', flags: ['watchdog:nan_inf'] });

    // Direct reader verification
    const read1 = readNewWakeups(f.store.state, 0);
    assert.equal(read1.events.length, 2);
    assert.equal(formatWakeupNotification(read1.events[0]!).level, 'warning');
    assert.equal(readNewWakeups(f.store.state, read1.nextOffset).events.length, 0);

    // Extension drains once and does not duplicate on subsequent hook invocations.
    handlers.get('tool_call')?.({}, mockCtx);
    assert.equal(notifications.length, 2);
    assert.match(notifications[0]!.text, /Tier 1 watchdog \(nan_inf\) stopped run-test1/);
    assert.match(notifications[1]!.text, /MLStack run-test1 cancelled \[watchdog:nan_inf\]/);

    handlers.get('tool_call')?.({}, mockCtx);
    assert.equal(notifications.length, 2, 'Delivered wakeups are not re-notified');
    assert.equal(sentMessages.length, 0);

    // Cleanly stop interval timer on session_shutdown.
    handlers.get('session_shutdown')?.({}, mockCtx);
    void resolve;
  } finally { f.cleanup(); }
});
