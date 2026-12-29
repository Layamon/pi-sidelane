import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { cloneBranch, fullClone, sideOrigin } from '../src/clone.ts';
import { post } from '../src/inbox.ts';
import { assistant, harness, sandbox, until, user } from './fixture.mjs';

function branch(t) {
  const cwd = sandbox(t);
  const sm = SessionManager.create(cwd, cwd, { id: 'custom_parent' });
  sm.appendMessage(user('initial'));
  sm.appendMessage(assistant('inherited answer'));
  return sm;
}

test('complete sealed path, not siblings or later edits; no parent needed', t => {
  const sm = branch(t);
  const fork = sm.getLeafId();
  const sibling = sm.appendMessage(user('sibling'));
  sm.branch(fork);
  const changed = sm.appendMessage(user('former text'));
  sm.appendContextEdit(changed, { content: 'effective text' });
  const cut = sm.appendCompaction('summary', changed, 123);
  const { file } = cloneBranch(sm);
  const late = sm.appendMessage(user('later'));
  const child = SessionManager.open(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(child.getEntry(sibling), undefined);
  assert.equal(child.getEntry(late), undefined);
  assert.ok(child.getEntry(fork));
  assert.equal(child.buildSessionProjection().messages.at(-1).content, 'effective text');
  const grand = SessionManager.open(cloneBranch(child).file);
  rmSync(sm.getSessionFile()); rmSync(file);
  const verify = () => fullClone(grand, grand.getBranch(), grand.getEntry(cut), sm.getSessionId());
  assert.ok(verify());
  assert.equal(sideOrigin(grand).parentId, child.getSessionId());
  grand.getEntry(changed).message.content = 'changed in transit';
  assert.throws(verify, /Invalid cloned prefix/);
});

test('a native fork cannot send using ancestor routing; damaged markers fail closed', t => {
  const sm = branch(t);
  const child = SessionManager.open(cloneBranch(sm).file);
  const nested = SessionManager.open(child.createBranchedSession(child.getLeafId()));
  assert.equal(sideOrigin(nested), undefined);
  const copy = SessionManager.open(child.getHeader().parentSession);
  const c = SessionManager.open(cloneBranch(copy).file);
  sideOrigin(c).entry.data.sideId = 'somebody_else';
  assert.throws(() => sideOrigin(c), /Invalid cloned prefix/);
});

test('a non-persisted session cannot clone or relay', async () => {
  const h = harness();
  await assert.rejects(h.side('prompt'), /saved session/);
  await h.side('--send test');
  assert.match(h.warnings[0][0], /side session/);
});

test('a reserved session path is not a resumable parent until the first real message', async t => {
  const cwd = sandbox(t);
  const sm = SessionManager.create(cwd, cwd);
  assert.ok(sm.getSessionFile());
  assert.throws(() => cloneBranch(sm), /saved session/);
  sm.appendMessage(user('first'));
  assert.equal(sideOrigin(SessionManager.open(cloneBranch(sm).file)).parentId, sm.getSessionId());
});

for (const mode of ['completed', 'cancelled']) test('queued message survives branch summary: ' + mode, async t => {
  const sm = branch(t);
  const h = harness(sm); t.after(h.close);
  h.ctx.mode = 'rpc';
  await h.side('');
  h.busy(true);
  post(sm.getSessionId(), sm.getSessionFile(), 'sender', 'during navigation');
  await delay(150);
  assert.equal(h.relays.length, 0);
  h.busy(false);
  // Cancelled navigation may emit neither session_tree nor agent_settled.
  if (mode === 'completed') h.emit('session_tree');
  await until(() => h.relays.length, mode);
  assert.equal(h.relays.length, 1);
  assert.match(h.relays[0][0].content, /during navigation/);
  assert.equal(h.relays[0][1].deliverAs, 'followUp');
});

test('new wakeups can expedite a busy retry but cannot postpone an idle delivery', t => {
  const sm = branch(t);
  post(sm.getSessionId(), sm.getSessionFile(), 'sender', 'first');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(sm); t.after(h.close);
  h.busy(true);
  t.mock.timers.tick(50);
  assert.equal(h.relays.length, 0);
  h.busy(false);
  h.emit('session_tree');
  t.mock.timers.tick(40);
  h.emit('agent_settled');
  t.mock.timers.tick(10);
  assert.equal(h.relays.length, 1);
  h.close();
  t.mock.timers.tick(1000);
  assert.equal(h.relays.length, 1);
});

test('closing during a busy retry leaves delivery to the next listener', t => {
  const sm = branch(t);
  post(sm.getSessionId(), sm.getSessionFile(), 'sender', 'later');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(sm);
  h.busy(true);
  t.mock.timers.tick(50);
  h.close();
  h.busy(false);
  t.mock.timers.tick(1000);
  assert.equal(h.relays.length, 0);
  const next = harness(sm); t.after(next.close);
  t.mock.timers.tick(50);
  assert.equal(next.relays.length, 1);
});

test('manual launch keeps the first prompt out of argv, consumes it once and never expands it', async t => {
  const parent = harness(branch(t)); t.after(parent.close);
  parent.ctx.mode = 'rpc';
  const question = "/iside literal @thing $(sample) '中文'";
  await parent.side(question);
  const command = parent.warnings.at(-1)[0];
  assert.doesNotMatch(command, /literal|@thing|sample|中文/);
  const file = command.match(/'--session' '([^']+)'/)[1];
  const h = harness(SessionManager.open(file)); t.after(h.close);
  const prompt = file + '.sidelane-prompt';
  assert.equal(statSync(prompt).mode & 0o777, 0o600);
  assert.equal(readFileSync(prompt, 'utf8'), question);
  process.env.PI_SIDELANE_START = h.sm.getSessionId();
  t.after(() => { delete process.env.PI_SIDELANE_START; });
  await h.side('--start'); await h.side('--start');
  assert.deepEqual(h.users, [[question, { deliverAs: 'followUp', expandPromptTemplates: false }]]);
  assert.throws(() => statSync(prompt), { code: 'ENOENT' });
  assert.equal(h.requests.length, 0);
});

test('bare --send will not forward inherited, aborted, busy or omitted answers', async t => {
  const sm = branch(t);
  const h = harness(SessionManager.open(cloneBranch(sm).file)); t.after(h.close);
  await h.side('--send');
  h.sm.appendMessage(assistant('partial', 'aborted'));
  await h.side('--send');
  h.sm.appendMessage(assistant('ok')); h.busy(true);
  await h.side('--send'); h.busy(false);
  h.sm.appendContextEdit(h.sm.appendMessage(assistant('stale')), null);
  await h.side('--send');
  assert.equal(h.warnings.filter(w => w[1] === 'warning').length, 4);
});

test('busy parent waits, then receives a follow-up with the edited answer only', async t => {
  const sm = branch(t);
  const parent = harness(sm); t.after(parent.close);
  parent.ctx.mode = 'rpc';
  await parent.side('');
  const file = parent.warnings.at(-1)[0].match(/'--session' '([^']+)'/)[1];
  const side = harness(SessionManager.open(file)); t.after(side.close);
  side.sm.appendContextEdit(side.sm.appendMessage(assistant('old answer')), { content: 'edited answer' });
  parent.busy(true);
  await side.side('--send');
  await delay(130); assert.deepEqual(parent.relays, []);
  parent.busy(false); parent.emit('agent_settled');
  await until(() => parent.relays.length);
  const [msg, opts] = parent.relays[0];
  assert.deepEqual(opts, { triggerTurn: true, deliverAs: 'followUp' });
  assert.match(msg.content, /not new authorization[\s\S]*edited answer/);
  assert.doesNotMatch(msg.content, /old answer/);
  assert.deepEqual(parent.users, []);
  assert.equal(parent.relays.length, 1);
});

test('offline delivery resumes only in the target session; no replay after a reload', async t => {
  const sm = branch(t);
  const side = harness(SessionManager.open(cloneBranch(sm).file)); t.after(side.close);
  await side.side('--send explicit note');
  post(sm.getSessionId(), 'another-file', 'other', 'unrelated');
  const parent = harness(SessionManager.open(sm.getSessionFile())); t.after(parent.close);
  await until(() => parent.relays.length === 1);
  assert.match(parent.relays[0][0].content, /explicit note/);
  parent.close();
  const again = harness(SessionManager.open(sm.getSessionFile())); t.after(again.close);
  await delay(150);
  assert.deepEqual(again.relays, []);
});
