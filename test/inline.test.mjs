import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { questionContext } from '../src/question.ts';
import { assistant, harness, text, until, user } from './fixture.mjs';

const prompt = h => h.requests.at(-1).context.messages[0].content;

test('two explicit commands only; no tool registration or input interception', () => {
  const h = harness();
  assert.deepEqual(Object.keys(h.commands).sort(), ['iside', 'side']);
  assert.equal(h.handlers.input, undefined);
});

test('send only visible projected text and the question, not hidden blocks, stale edits, or calls', async () => {
  const h = harness();
  const sm = h.sm;
  sm.appendContextEdit(sm.appendMessage(user('OLD_TEXT')), { content: 'Changed text.' });
  sm.appendContextEdit(sm.appendMessage(user('OMIT_THIS')), null);
  sm.appendCustomEntry('hidden', { secret: 'CUSTOM_STATE' });
  sm.appendMessage(assistant([{ type: 'thinking', thinking: 'PRIVATE_THOUGHT' }, text('Visible.'),
    { type: 'toolCall', id: 'a', name: 'inspect', arguments: { value: 'NOT_AN_ARGUMENT' } }], 'toolUse'));
  sm.appendMessage({ role: 'toolResult', toolCallId: 'a', toolName: 'inspect', content: [text('blue result')],
    details: { hidden: 'RAW_DETAILS' }, isError: false, timestamp: 4 });
  sm.appendMessage({ role: 'bashExecution', command: 'HIDDEN_COMMAND', excludeFromContext: true, output: 'HIDDEN_OUTPUT', timestamp: 5 });
  const before = sm.getLeafId();
  await h.ask('What color?');
  await until(() => h.usage.length);
  assert.equal(sm.getLeafId(), before);
  assert.deepEqual(h.requests[0].context.tools, []);
  assert.equal(h.requests[0].options.reasoning, 'high');
  assert.match(prompt(h), /Changed text\.[\s\S]*Visible\.[\s\S]*blue result[\s\S]*What color\?/);
  assert.doesNotMatch(JSON.stringify(h.requests), /OLD_TEXT|OMIT_THIS|CUSTOM_STATE|PRIVATE_THOUGHT|NOT_AN_ARGUMENT|RAW_DETAILS|HIDDEN_/);
  assert.doesNotMatch(JSON.stringify(h.usage), /What color|reply/);
  assert.deepEqual([h.relays, h.users], [[], []]);
});

test('uses the checkpoint and tail, not earlier raw entries; keeps the question whole', async () => {
  const h = harness();
  h.sm.appendMessage(user('RAW_BEFORE_CUT'));
  const tail = h.sm.appendMessage(user('current tail'));
  h.sm.appendCompaction('useful summary', tail, 123);
  await h.ask('where?');
  assert.match(prompt(h), /useful summary[\s\S]*current tail/);
  assert.doesNotMatch(prompt(h), /RAW_BEFORE_CUT/);
  h.ctx.model.contextWindow = 6000;
  h.sm.appendMessage(user('文字'.repeat(8000)));
  const result = questionContext(h.ctx, [], 'final request');
  assert.match(result.messages[0].content, /clipped[\s\S]+final request$/);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 6000);
  assert.throws(() => questionContext(h.ctx, [], 'x'.repeat(10000)), /exceeds/);
});

test('inline follow-ups never enter the parent; clear and branch changes forget them', async () => {
  const h = harness();
  await h.ask('one'); await until(() => h.usage.length === 1);
  h.sm.appendMessage(user('new parent context'));
  await h.ask('two'); await until(() => h.usage.length === 2);
  assert.match(prompt(h), /new parent context[\s\S]*one[\s\S]*reply[\s\S]*two$/);
  await h.ask('--clear');
  await h.ask('three'); await until(() => h.usage.length === 3);
  assert.doesNotMatch(prompt(h), /\bone\b|two|reply/);
  h.emit('session_tree');
  await h.ask('four'); await until(() => h.usage.length === 4);
  assert.doesNotMatch(prompt(h), /three|reply/);
  assert.equal(h.sm.getBranch().length, 1);
});

for (const reason of ['toolUse', 'stop']) test(`tool-call response with ${reason} cannot dispatch or enter follow-ups`, async () => {
  const h = harness(undefined, () => assistant([text('pretend answer'),
    { type: 'toolCall', id: 'abc', name: 'write', arguments: { path: 'not-created' } }], reason));
  let executions = 0;
  h.pi.exec = () => { executions++; };
  await h.ask('question'); await until(() => h.warnings.length);
  assert.match(h.warnings[0][0], /cannot run tools/);
  assert.equal(executions, 0);
  assert.equal(h.view(), '');
  await h.ask('retry'); await until(() => h.warnings.length === 2);
  assert.doesNotMatch(prompt(h), /pretend answer|not-created/);
  assert.deepEqual([h.relays, h.users, h.sm.getBranch()], [[], [], []]);
});

test('Esc aborts only the inline stream, stale completion cannot replace the next answer', async () => {
  let finish, n = 0;
  const h = harness(undefined, () => ++n === 1 ? new Promise(resolve => { finish = resolve; }) : assistant('second reply'));
  h.busy(true);
  await h.ask('one'); await until(() => h.view().includes('partial text'));
  await h.ask('not now'); assert.equal(h.requests.length, 1);
  assert.equal(h.key('x'), undefined);
  assert.deepEqual(h.key('\x1b'), { consume: true });
  assert.ok(h.requests[0].options.signal.aborted);
  assert.match(h.view(), /partial text[\s\S]*stopped/i);
  assert.deepEqual(h.key('\x1b'), { consume: true });
  assert.match(h.view(), /partial text/);
  await h.ask('two'); await until(() => h.view().includes('second reply'));
  finish(assistant('stale reply')); await tick();
  assert.match(h.view(), /second reply/);
  assert.doesNotMatch(prompt(h), /stale|\bone\b/);
  assert.equal(h.usage.length, 0);
  h.busy(false); h.emit('agent_settled');
  assert.equal(h.usage.length, 1);
  assert.deepEqual([h.users, h.relays], [[], []]);
});

for (const event of ['session_tree', 'session_shutdown', 'session_start']) test(`${event} disposes the running question`, async () => {
  let finish;
  const h = harness(undefined, () => new Promise(resolve => { finish = resolve; }));
  await h.ask('old'); h.emit(event);
  assert.ok(h.requests[0].options.signal.aborted);
  finish(assistant('stale')); await tick();
  assert.equal(h.view(), '');
  assert.equal(h.usage.length, 0);
});

test('the inline text budget includes the notice at the clipping boundary', () => {
  for (const n of [8100, 8158, 8159]) {
    const h = harness();
    h.ctx.model.contextWindow = 0;
    h.sm.appendMessage(user('x'.repeat(n)));
    const { content } = questionContext(h.ctx, [], 'q').messages[0];
    assert.ok(Buffer.byteLength(content) <= 8192, String(n));
    assert.ok(content.endsWith('Inline question:\nq'));
  }
});

test('a long inline question gets the same allowance even with a clipping notice', () => {
  for (const history of [false, true]) {
    const h = harness();
    h.ctx.model.contextWindow = 0;
    if (history) h.sm.appendMessage(user('history '.repeat(2000)));
    for (const q of ['q'.repeat(7900), '你'.repeat(2633)]) {
      const { content } = questionContext(h.ctx, [], q).messages[0];
      assert.ok(content.endsWith('Inline question:\n' + q));
      assert.ok(Buffer.byteLength(content) <= 8192);
    }
  }
});

test('unknown virtual windows get a bounded first question', async () => {
  const h = harness();
  h.ctx.getContextUsage = () => undefined;
  h.ctx.model.contextWindow = 0;
  h.sm.appendMessage(user('synthetic '.repeat(4000)));
  await h.ask('very first question');
  assert.equal(h.requests.length, 1);
  assert.match(prompt(h), /clipped[\s\S]*very first question$/);
  assert.ok(Buffer.byteLength(prompt(h)) < 8192);
});

for (const physical of [undefined, 'resolved']) test('account for the actual response model: ' + physical, async () => {
  const h = harness(undefined, () => ({ ...assistant('response'), provider: 'routed', model: 'alias', responseModel: physical }));
  await h.ask('question'); await until(() => h.usage.length);
  assert.equal(h.usage[0].provider, 'routed');
  assert.equal(h.usage[0].model, physical ?? 'alias');
});

test('provider failure does not expose error text or create a user prompt', async () => {
  const h = harness(undefined, () => { throw Error('provider details'); });
  await h.ask('question');
  assert.equal(h.warnings.length, 1);
  assert.doesNotMatch(h.warnings[0][0], /provider details/);
  assert.deepEqual(h.users, []);
});
