// node --experimental-strip-types --test scripts/commit-suggestion.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { requestCommit } from '../src/lib/commitSuggestion.ts';

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = new Map(), sent = [], updates = [];
  const start = (manual = false, controller = new AbortController(), send = (packet) => !!sent.push(packet)) =>
    requestCommit(pending, send, 'session', { manual, signal: controller.signal, update: (...args) => updates.push(args) },
      { offline: 'offline', timeout: 'timeout', failed: 'failed' });
  const receive = (packet, data) => pending.get(packet.rid)?.receive({ rid: packet.rid, ok: true, ...data });
  return { pending, sent, updates, start, receive };
}

test('local draft and AI share 15 seconds; late reply cannot overwrite a retry', async (t) => {
  const { pending, sent, updates, start, receive } = setup(t);
  const auto = start();
  receive(sent[0], { draft: true, message: 'files' });
  t.mock.timers.tick(10000);
  receive(sent[0], { message: 'summary', merge: true });
  assert.equal(sent[1].hints, 'summary');
  t.mock.timers.tick(5000);
  await assert.rejects(auto, /timeout/);
  assert.equal(pending.size, 0);
  const retry = start(true);
  receive(sent[1], { message: 'late' });
  t.mock.timers.tick(16000);
  receive(sent[2], { message: 'fresh' });
  await retry;
  assert.deepEqual(updates, [['files', false], ['summary', true], ['fresh', false]]);
});

test('editing or closing cancels both phases; file names are not AI hints', async (t) => {
  const { pending, sent, updates, start, receive } = setup(t);
  const controller = new AbortController();
  const auto = start(false, controller);
  receive(sent[0], { fallback: true, message: 'files' });
  assert.equal(sent[1].hints, undefined);
  controller.abort();
  receive(sent[1], { message: 'late' });
  await auto;
  assert.deepEqual(updates, [['files', true]]);
  const close = new AbortController();
  const again = start(false, close);
  close.abort();
  receive(sent[2], { merge: true, message: 'late' });
  await again;
  assert.equal(sent.length, 3);
  assert.equal(pending.size, 0);
});

test('failed send, disconnect, no response and manual timeout release waiters', async (t) => {
  const { pending, start } = setup(t);
  await assert.rejects(start(false, undefined, () => false), /offline/);
  const offline = start();
  for (const w of pending.values()) w.disconnect();
  await assert.rejects(offline, /offline/);
  for (const manual of [false, true]) {
    const request = start(manual);
    t.mock.timers.tick(manual ? 120000 : 15000);
    await assert.rejects(request, /timeout/);
  }
  assert.equal(pending.size, 0);
});
