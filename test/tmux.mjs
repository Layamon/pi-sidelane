// Opt-in integration test. Real Pi and tmux, private socket and Pi profile,
// synthetic messages, no provider credentials or external model service.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const content = m => typeof m?.content === 'string' ? m.content : m?.content?.map(c => c.text ?? '').join('') ?? '';
const question = "@literal /iside 'nested' $(not-a-command) 中文?";
const answer = 'side result ready';
const first = 'inline: what changed?';
const second = 'inline: why?';
const tool = 'inline: tool test';
const busy = 'keep the main turn open';
const cancelled = 'inline: please cancel';

for (const mode of ['regular', 'fullscreen']) test(`${mode}: inline panel during work, reader, independent child and offline follow-up`, { timeout: 80000 }, async t => {
  const temp = mkdtempSync(join(tmpdir(), 'sl-'));
  const cwd = join(temp, 'work');
  const agent = join(temp, 'agent');
  const sessionDir = join(temp, 'sessions');
  for (const dir of [cwd, agent, sessionDir]) mkdirSync(dir);
  const env = { PATH: process.env.PATH, HOME: process.env.SIDELANE_TEST_HOME ?? temp,
    PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', TMPDIR: temp, TERM: 'xterm-256color', LC_ALL: 'C.UTF-8' };
  const socket = join(temp, 'tmux.sock');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { env, encoding: 'utf8' }).trimEnd();
  const requests = [];
  const parentHold = Promise.withResolvers();
  const cancelHold = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const message = body.messages.at(-1);
    const value = content(message);
    requests.push(body);
    if (value === busy) await parentHold.promise;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
      id: 'stub', object: 'chat.completion.chunk', created: 1, model: 'stub', choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    if (value.endsWith(cancelled)) {
      emit({ role: 'assistant', content: 'waiting for cancel' }, null);
      await cancelHold.promise;
      if (res.destroyed) return;
    }
    if (value === question || value.endsWith(tool)) {
      const path = value === question ? 'side.txt' : 'must-not-exist.txt';
      emit({ role: 'assistant', tool_calls: [{ index: 0, id: 'write-side', type: 'function',
        function: { name: 'write', arguments: JSON.stringify({ path, content: 'test output' }) } }] }, 'tool_calls');
    } else {
      const reply = value === busy ? 'main completed' : message.tool_call_id === 'write-side' ? answer :
        value.endsWith(first) ? 'first inline answer' : value.endsWith(second) ?
          '**second inline answer**\n\n```js\nconst sum = 7;\n```\n\n' + Array.from({ length: 90 }, (_, n) => `row ${100 + n}`).join('\n') : 'normal answer';
      emit({ role: 'assistant', content: reply }, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  t.after(() => {
    parentHold.resolve(); cancelHold.resolve();
    if (existsSync(socket)) try { tmux('kill-server'); } catch { /* server already exited */ }
    server.closeAllConnections(); server.close();
    // A just-terminated Pi can still be closing its compiler cache.
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const packages = [process.env.SIDELANE_TEST_PACKAGE ?? fileURLToPath(new URL('../', import.meta.url))];
  const extensions = process.env.SIDELANE_TEST_EXTENSION ? [process.env.SIDELANE_TEST_EXTENSION] : [];
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ packages, extensions, defaultProvider: 'stub',
    defaultModel: 'stub', sessionDir, defaultProjectTrust: 'never' }));
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { stub: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'stub' }],
  } } }));
  const sessions = () => readdirSync(sessionDir).filter(n => n.endsWith('.jsonl')).map(n => {
    const path = join(sessionDir, n);
    const rows = readFileSync(path, 'utf8').split('\n');
    return { path, entries: rows.slice(0, -1).map(line => JSON.parse(line)) };
  });
  const main = () => sessions().find(s => s.entries[0] && !s.entries[0].parentSession);
  const child = () => sessions().find(s => s.entries[0]?.parentSession);
  const count = value => requests.filter(r => content(r.messages.at(-1)).includes(value)).length;
  const capture = pane => tmux('capture-pane', '-pt', pane, '-S', '-80');
  const send = (pane, value) => { tmux('send-keys', '-lt', pane, value); tmux('send-keys', '-t', pane, 'Enter'); };
  async function until(probe, label, pane) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const x = probe();
      if (x) return x;
      await delay(60);
    }
    assert.fail(label + '\n' + capture(pane));
  }
  const parent = tmux('new-session', '-d', '-x', '156', '-y', '50', '-c', cwd, '-P', '-F', '#{pane_id}', 'pi', '--tui-mode', mode, '--no-mcp');
  const screen = () => tmux('capture-pane', '-pt', parent);
  const key = data => tmux('send-keys', '-t', parent, data);
  await until(() => capture(parent).includes('stub'), 'parent start', parent);
  send(parent, 'ordinary?');
  await until(() => main()?.entries.some(e => content(e.message) === 'normal answer'), 'parent answer', parent);
  assert.equal(content(requests[0].messages.at(-1)), 'ordinary?');
  send(parent, busy);
  await until(() => count(busy), 'main request', parent);
  send(parent, '/iside ' + first);
  await until(() => screen().includes('first inline answer'), 'inline answer during main request', parent);
  assert.match(screen(), /╭─ inline: what changed\?.*╮[\s\S]*│ first inline answer.*│[\s\S]*╰─ Esc close .*╯/);
  send(parent, '/iside ' + cancelled);
  await until(() => screen().includes('waiting for cancel'), 'streamed delta', parent);
  assert.match(screen(), /╭─ .+ inline: please cancel[\s\S]*╰─ Esc stop/);
  key('Escape');
  await until(() => screen().includes('stopped · Esc close'), 'stop inline only', parent);
  key('Escape'); await delay(100);
  assert.match(screen(), /waiting for cancel[\s\S]*stopped · Esc close/);
  await delay(510);
  key('Escape');
  await until(() => !screen().includes('waiting for cancel'), 'close stopped answer', parent);
  key('Escape'); await delay(100);
  assert.ok(!main().entries.some(e => e.message?.stopReason === 'aborted'));
  cancelHold.resolve();
  send(parent, '/iside ' + second);
  await until(() => screen().includes('second inline answer'), 'second answer', parent);
  const history = content(requests.at(-1).messages.at(-1));
  assert.ok(history.includes(first) && history.includes('first inline answer') && !history.includes(cancelled));
  const panel = screen().match(/╭─ inline: why\?.*╮[\s\S]*?╰─ Esc close .*╯/)?.[0];
  assert.ok(panel && panel.split('\n').length <= 25, screen());
  assert.match(panel, /after: inline: what changed\?[\s\S]*second inline answer[\s\S]*const sum = 7;[\s\S]*↓ .*more lines · ctrl\+o/);
  assert.doesNotMatch(panel, /\*\*second|row 189/);
  if (mode === 'fullscreen') {
    const y = screen().split('\n').findIndex(l => l.includes('row 100')) + 1;
    assert.ok(y > 0 && panel.includes('✕'));
    tmux('send-keys', '-lt', parent, `\x1b[<65;6;${y}M`);
    await until(() => screen().includes('│ ↑ '), 'wheel over panel', parent);
  }
  // Submit neither the current draft nor an interrupt if the reader is
  // opened and dismissed in a single terminal read.
  tmux('send-keys', '-lt', parent, 'draft-kept-here');
  await until(() => screen().includes('draft-kept-here'), 'editor draft', parent);
  tmux('send-keys', '-H', '-t', parent, '0f', '0d');
  tmux('send-keys', '-lt', parent, '--', '-intact');
  await until(() => screen().includes('draft-kept-here-intact'), 'Enter stays in reader', parent);
  key('C-u');
  await until(() => !screen().includes('draft-kept-here'), 'clear editor draft', parent);
  // Fullscreen checks viewport shortcuts before extension listeners.
  // Page Down in the same read must reach the reader before its first paint.
  tmux('send-keys', '-H', '-t', parent, '0f', '1b', '5b', '36', '7e');
  await until(() => /╭─ iside [\s\S]*row 14[0-9]/.test(screen()), 'page before first frame', parent);
  key('End');
  await until(() => screen().includes('row 189'), 'end of long answer', parent);
  key('C-o');
  await until(() => !screen().includes('╭─ iside '), 'toggle reader', parent);
  send(parent, '/iside');
  await until(() => screen().includes('╭─ iside '), 'history reader', parent);
  key('Home');
  await until(() => screen().includes('first inline answer'), 'first answer', parent);
  key('Escape');
  await until(() => !screen().includes('╭─ iside '), 'close reader', parent);
  key('Escape'); await delay(100);
  assert.match(screen(), /╭─ inline: why\?/);
  send(parent, '/iside ' + tool);
  await until(() => capture(parent).includes('cannot run tools'), 'tool refusal', parent);
  if (mode === 'fullscreen') {
    // With no inline panel behind the reader, a repeated Escape must
    // still be consumed after clicking the editor below the overlay.
    send(parent, '/iside');
    await until(() => screen().includes('╭─ iside '), 'reader without a panel', parent);
    const row = screen().split('\n').findIndex(line => line.includes('Working')) + 2;
    assert.ok(row > 45 && row < 50, screen());
    tmux('send-keys', '-lt', parent, `\x1b[<0;3;${row}M\x1b[<0;3;${row}m\x1b[27u\x1b[27u`);
    await until(() => !screen().includes('╭─ iside '), 'reader after editor click', parent);
    assert.ok(!main().entries.some(e => e.message?.stopReason === 'aborted'));
  }
  for (const query of [first, cancelled, second, tool]) {
    const r = requests.filter(r => content(r.messages.at(-1)).endsWith(query));
    assert.equal(r.length, 1);
    assert.ok(!r[0].tools?.length);
  }
  assert.ok(!existsSync(join(cwd, 'must-not-exist.txt')));
  assert.equal(sessions().length, 1);
  const snapshot = main();
  send(parent, '/side ' + question);
  const pane = await until(() => tmux('list-panes', '-t', parent, '-F', '#{pane_id}').split('\n').find(id => id !== parent), 'child pane', parent);
  assert.equal(tmux('display-message', '-pt', parent, '#{pane_active}'), '1');
  assert.ok(Number(tmux('display-message', '-pt', pane, '#{pane_left}')) > 0);
  await until(() => child()?.entries.some(e => content(e.message) === answer), 'child answer', pane);
  assert.equal(child().entries[0].parentSession, snapshot.path);
  assert.deepEqual(child().entries.slice(1, snapshot.entries.length), snapshot.entries.slice(1));
  assert.equal(readFileSync(join(cwd, 'side.txt'), 'utf8'), 'test output');
  assert.equal(count(question), 1);
  assert.equal(count(answer), 0);
  assert.doesNotMatch(JSON.stringify(sessions()), /inline:|first inline answer|second inline answer|waiting for cancel|draft-kept-here/);
  assert.ok(!readdirSync(sessionDir).some(s => s.endsWith('sidelane-prompt')));
  send(pane, '/reload');
  await until(() => /reloaded|reload complete/i.test(capture(pane)), 'child reload', pane);
  assert.equal(count(question), 1);
  send(pane, '/side --send');
  await until(() => capture(pane).includes('Queued for the parent'), 'relay request', pane);
  assert.equal(count(answer), 0);
  parentHold.resolve();
  await until(() => count(answer) === 1, 'busy delivery', parent);
  const entries = main().entries;
  const done = entries.findIndex(e => content(e.message) === 'main completed');
  assert.ok(done >= 0 && entries.findIndex(e => e.type === 'custom_message' && content(e).includes(answer)) > done);
  assert.ok(!JSON.stringify(entries).includes(question));
  // Inline requests also quote this turn as context, not as a new main request.
  assert.equal(requests.filter(r => content(r.messages.at(-1)) === busy).length, 1);
  await until(() => main().entries.filter(e => content(e.message) === 'normal answer').length === 2, 'relay completion', parent);
  tmux('kill-pane', '-t', parent);
  send(pane, '/side --send offline report');
  await delay(250);
  assert.equal(count('offline report'), 0);
  const resumed = tmux('new-window', '-c', cwd, '-P', '-F', '#{pane_id}', 'pi', '--no-mcp', '--session', snapshot.path);
  await until(() => count('offline report') === 1, 'offline delivery', resumed);
  assert.equal(count(answer), 1);
  assert.equal(count(question), 1);
  assert.equal(main().entries.filter(e => e.type === 'custom_message' && content(e).includes(answer)).length, 1);
});
