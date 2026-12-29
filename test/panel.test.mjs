import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { KeybindingsManager, setKeybindings, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { assistant, harness } from './fixture.mjs';

initTheme('dark');
const keys = new KeybindingsManager({ 'app.tools.expand': { defaultKeys: ['ctrl+o'] } });
setKeybindings(keys);
const esc = '\x1b', expand = '\x0f';
const long = Array.from({ length: 90 }, (_, i) => `paragraph ${100 + i}`).join('\n');
const view = (h, width) => stripTerminalSequences(h.view(width));
const read = (h, width = 80) => stripTerminalSequences(h.reader.render(width).join('\n'));
const mouse = (target, type, x, y, wheelDelta) => target.handleMouse({ type, x, y, width: 80, wheelDelta, button: 'left' });
const ask = async (h, q) => { await h.ask(q); await tick(); };

function live(t) {
  const wait = Promise.withResolvers();
  const h = harness(undefined, () => wait.promise);
  t.after(() => { h.close(); wait.resolve(assistant('late completion')); });
  return { h, wait };
}

test('question and follow-up in a themed frame, with Markdown, code and no terminal controls from the model', async () => {
  const h = harness(undefined, () => assistant('**answer**\n\n```ts\nconst n = 17;\n```\n\n\x1b[2Jend'));
  const colors = new Set();
  h.theme.fg = (token, value) => { colors.add(token); return value; };
  await ask(h, 'first\nquestion');
  const lines = h.widget.render(60);
  assert.match(lines[0], /^╭─ first question ─+╮$/);
  assert.match(lines.at(-1), /^╰─ .*Esc close.*╯$/);
  assert.ok(colors.has('borderMuted'));
  assert.ok(lines.slice(1, -1).every(l => l.startsWith('│ ') && l.endsWith(' │')));
  assert.match(view(h), /answer[\s\S]*const n = 17;[\s\S]*end/);
  assert.doesNotMatch(h.view(), /\*\*answer|\x1b\[2J/);
  assert.match(lines.find(l => stripTerminalSequences(l).includes('const n')), /\x1b\[/);
  await ask(h, 'why?');
  assert.match(view(h), /╭─ why\?[\s\S]*after: first question/);
  assert.equal(h.key(expand), undefined);
  assert.equal(h.key('\r'), undefined);
  assert.equal(h.reader, undefined);
});

test('wide text, emoji, resize and theme changes fit the terminal in both surfaces', async () => {
  const h = harness(undefined, () => assistant('**👋 中文 e\u0301** 🧑‍💻\n\n' + '中'.repeat(124)));
  await ask(h, '你好！👋'.repeat(30));
  const done = h.ask('');
  for (const width of [80, 28, 11, 7, 4, 2, 1, 0, 100]) {
    for (const component of [h.widget, h.reader]) {
      component.invalidate();
      const lines = component.render(width);
      if (width >= 7) assert.match(stripTerminalSequences(lines.join('\n')), /╭[\s\S]*╯/);
      for (const line of lines) {
        if (width >= 5) assert.equal(visibleWidth(line), width, line);
        else assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
      }
    }
  }
  h.key(esc); await done;
});

test('Esc stops the inline stream first, protects the editor, then closes without forgetting completed turns', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const { h, wait } = live(t);
  const colors = new Set();
  h.theme.fg = (token, s) => { colors.add(token); return s; };
  h.busy(true);
  await ask(h, 'why?');
  const start = view(h);
  assert.match(start, /Esc stop/);
  assert.ok(colors.has('borderAccent'));
  t.mock.timers.tick(110);
  assert.notEqual(view(h), start);
  assert.ok(h.tui.renders > 0);
  h.editor.isShowingAutocomplete = () => true;
  assert.equal(h.key(esc), undefined);
  h.editor.isShowingAutocomplete = () => false;
  h.tui.focus = {};
  assert.equal(h.key(esc), undefined);
  h.tui.focus = h.editor;
  assert.equal(h.requests[0].options.signal.aborted, false);
  assert.ok(h.key(esc)?.consume);
  assert.ok(h.requests[0].options.signal.aborted);
  wait.resolve(assistant('late completion')); await tick();
  const stopped = view(h), renders = h.tui.renders;
  assert.match(stopped, /partial text[\s\S]*stopped.*Esc close/i);
  assert.doesNotMatch(stopped, /late completion/);
  t.mock.timers.tick(490);
  assert.ok(h.key(esc)?.consume);
  assert.equal(view(h), stopped);
  t.mock.timers.tick(501);
  assert.equal(h.tui.renders, renders);
  assert.ok(h.key(esc)?.consume);
  assert.equal(view(h), '');
  assert.ok(h.key(esc)?.consume);
  t.mock.timers.tick(500);
  assert.equal(h.key(esc), undefined);
  assert.deepEqual([h.users, h.relays, h.usage], [[], [], []]);
});

test('long answers follow the stream, show the start on completion and expand only with editor focus', async t => {
  const { h, wait } = live(t);
  h.busy(true);
  h.tui.terminal.rows = 24;
  h.ctx.modelRegistry.streamSimple = () => ({
    async *[Symbol.asyncIterator]() { yield { type: 'text_delta', delta: long }; await wait.promise; },
    result: () => wait.promise,
  });
  await ask(h, 'long');
  assert.match(view(h), /↑ .*more lines.*ctrl\+o[\s\S]*paragraph 189/);
  assert.equal(h.widget.render(80).length, 12);
  h.tui.mode = 'fullscreen';
  mouse(h.widget, 'wheel', 4, 3, -4);
  assert.doesNotMatch(view(h), /paragraph 189/);
  mouse(h.widget, 'wheel', 4, 3, 100);
  assert.match(view(h), /paragraph 189/);
  wait.resolve(assistant(long)); await tick();
  assert.match(view(h), /paragraph 100[\s\S]*↓ .*more lines.*ctrl\+o/);
  h.busy(false);
  assert.equal(h.widget.render(80).length, 14);
  h.tui.focus = {};
  assert.equal(h.key(expand), undefined);
  h.tui.focus = h.editor;
  h.editor.isShowingAutocomplete = () => true;
  assert.equal(h.key(expand), undefined);
  h.editor.isShowingAutocomplete = () => false;
  assert.ok(h.key(expand)?.consume);
  assert.match(read(h), /╭─ iside[\s\S]*long[\s\S]*paragraph 100/);
  h.key('\x1b[6~');
  assert.doesNotMatch(read(h), /paragraph 100/);
  h.key('\x1b[F');
  assert.match(read(h), /paragraph 189/);
  h.key('\x1b[H');
  assert.match(read(h), /paragraph 100/);
  h.key(expand);
  assert.equal(h.reader, undefined);
  assert.match(view(h), /paragraph 100/);
});

test('stopping a long stream keeps the visible tail in view', async t => {
  const { h, wait } = live(t);
  h.ctx.modelRegistry.streamSimple = () => ({
    async *[Symbol.asyncIterator]() { yield { type: 'text_delta', delta: long }; await wait.promise; },
    result: () => wait.promise,
  });
  await ask(h, 'long');
  const before = view(h);
  assert.match(before, /paragraph 189/);
  h.key(esc);
  assert.match(view(h), /paragraph 189[\s\S]*stopped · Esc close/);
  assert.deepEqual(view(h).split('\n').slice(1, -1), before.split('\n').slice(1, -1));
});

test('stopping between paints does not jump to the buffered end of a long reply', async t => {
  const { h, wait } = live(t);
  const more = Promise.withResolvers();
  h.ctx.modelRegistry.streamSimple = () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'text_delta', delta: long };
      await more.promise;
      yield { type: 'text_delta', delta: '\n' + long.replaceAll('paragraph', 'later') };
      await wait.promise;
    },
    result: () => wait.promise,
  });
  await ask(h, 'watch');
  const previous = view(h).split('\n').filter(line => line.includes('paragraph'));
  assert.ok(previous.length > 1);
  more.resolve();
  await tick();
  h.key(esc);
  assert.deepEqual(view(h).split('\n').filter(line => line.includes('paragraph')), previous);
  h.key(expand);
  h.key('\x1b[F');
  assert.match(read(h), /later 189/);
});

for (const layout of ['table', 'short']) test(`stop preserves the last ${layout} paint while the reader includes new deltas`, async t => {
  const { h, wait } = live(t);
  h.busy(true);
  h.tui.terminal.rows = 24;
  const more = Promise.withResolvers();
  const initial = layout === 'table' ? ['| name | id |', '|---|---|', ...Array.from({ length: 30 },
    (_, i) => `| ${'a'.repeat(20)} | ${i + 1} |`)].join('\n') : 'short';
  const suffix = layout === 'table' ? '\n| changed | wider-column-content |' : ' but more arrived';
  h.ctx.modelRegistry.streamSimple = () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'text_delta', delta: initial };
      await more.promise;
      yield { type: 'text_delta', delta: suffix };
      await wait.promise;
    },
    result: () => wait.promise,
  });
  await ask(h, 'watch');
  const before = view(h, 40).split('\n').slice(1, -1);
  assert.ok(before.some(l => l.includes(layout === 'table' ? '30' : 'short')));
  more.resolve(); await tick();
  h.key(esc);
  assert.deepEqual(view(h, 40).split('\n').slice(1, -1), before);
  assert.match(view(h, 40), /ctrl\+o/);
  assert.ok(h.key(expand)?.consume);
  h.key('\x1b[F');
  assert.ok(read(h).includes(layout === 'table' ? 'wider-column-content' : 'more arrived'));
});

test('a buffered preview with no expand binding points to the reader, not a new question', async t => {
  t.after(() => keys.setUserBindings({}));
  keys.setUserBindings({ 'app.tools.expand': [] });
  const { h, wait } = live(t);
  const more = Promise.withResolvers();
  h.ctx.modelRegistry.streamSimple = (_, context, options) => {
    h.requests.push({ context, options });
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'text_delta', delta: 'partial' };
        await more.promise;
        yield { type: 'text_delta', delta: ' text' };
        await wait.promise;
      },
      result: () => wait.promise,
    };
  };
  h.tui.mode = 'fullscreen';
  await ask(h, 'watch');
  assert.match(view(h, 80), /partial/);
  more.resolve(); await tick();
  h.key(esc);
  const footer = view(h, 80).split('\n').at(-1);
  assert.match(footer, /more · \/iside ─+╯$/);
  assert.doesNotMatch(footer, /ctrl\+o|\/iside more/);
  assert.equal(h.key(expand), undefined);
  const row = h.widget.render(80).length - 1;
  assert.equal(mouse(h.widget, 'click', footer.indexOf('Esc'), row), undefined);
  assert.ok(mouse(h.widget, 'click', footer.indexOf('/iside'), row)?.handled);
  assert.match(read(h), /partial text/);
  assert.equal(h.requests.length, 1);
});

test('when only one shortcut fits, show a complete binding above a tiny editor', async t => {
  t.after(() => keys.setUserBindings({}));
  keys.setUserBindings({ 'app.tools.expand': ['ctrl+o', 'ctrl+g'] });
  const h = harness(undefined, () => assistant(long));
  await ask(h, 'read');
  assert.match(view(h, 12), /ctrl\+[og]/);
  h.tui.terminal.rows = 14;
  assert.match(view(h, 12).split('\n').at(-1), /ctrl\+[og]/);
  assert.match(view(h, 24).split('\n').at(-1), /Esc close · ctrl\+[og] ─*╯$/);
  assert.match(view(h, 80).split('\n').at(-1), /Esc close.*ctrl\+o\/ctrl\+g/);
  assert.ok(h.key('\x07')?.consume);
  assert.match(read(h), /paragraph 100/);
  h.key(esc);
});

test('a narrow scrolled panel keeps the expand key visible and clickable', async () => {
  const h = harness(undefined, () => assistant(long));
  h.tui.mode = 'fullscreen';
  await ask(h, 'expand');
  view(h, 40);
  mouse(h.widget, 'wheel', 4, 3, 10);
  const line = view(h, 40).split('\n')[1];
  assert.match(line, /↑.*10.*↓.*ctrl\+o/);
  assert.equal(visibleWidth(line), 40);
  assert.match(view(h, 12), /ctrl\+o/);
  const click = { type: 'click', x: 5, y: 1, width: 12, button: 'left' };
  assert.ok(h.widget.handleMouse(click)?.handled);
  assert.ok(h.reader);
  h.key(esc);
});

test('fullscreen wheel, more and close hit regions stay local to each surface', async () => {
  const h = harness(undefined, () => assistant(long));
  h.tui.mode = 'fullscreen';
  await ask(h, 'expand');
  const before = view(h, 80);
  assert.equal(visibleWidth(before.split('✕')[0]), 76);
  assert.equal(mouse(h.widget, 'click', 10, 0), undefined);
  assert.ok(mouse(h.widget, 'wheel', 2, 1, 5)?.handled);
  const lines = view(h, 80).split('\n');
  assert.match(lines[1], /↑/);
  assert.equal(mouse(h.widget, 'click', 70, 1), undefined);
  assert.ok(mouse(h.widget, 'press', 3, 1)?.handled);
  assert.ok(mouse(h.widget, 'click', 3, 1)?.handled);
  assert.match(read(h), /✕/);
  assert.ok(mouse(h.reader, 'wheel', 6, 3, 90)?.handled);
  assert.match(read(h), /paragraph 189/);
  assert.ok(mouse(h.reader, 'click', 76, 0)?.handled);
  assert.equal(h.reader, undefined);
  assert.ok(mouse(h.widget, 'click', 76, 0)?.handled);
  assert.equal(h.widget, undefined);
  const done = h.ask('');
  assert.match(read(h), /paragraph 100/);
  h.key('q'); await done;
  assert.equal(h.requests.length, 1);
});

test('a fullscreen click cannot open the reader over a dialog or autocomplete', async () => {
  const h = harness(undefined, () => assistant(long));
  h.tui.mode = 'fullscreen';
  await ask(h, 'long');
  const row = view(h, 80).split('\n').findIndex(line => line.includes('↓ '));
  assert.ok(row > 0);
  for (const focus of [{}, { actionHandlers: new Map(), isShowingAutocomplete: () => true }]) {
    h.tui.focus = focus;
    mouse(h.widget, 'click', 3, row);
    assert.equal(h.reader, undefined);
  }
  assert.deepEqual(h.pasted, []);
});

for (const [name, key] of [['Enter', '\r'], ['Esc', '\x1b[27u'], ['typing', '你']]) {
  test('the reader owns ' + name + ' in the same input batch as Ctrl+O', async () => {
    const h = harness(undefined, () => assistant(long));
    h.busy(true);
    await ask(h, 'long');
    view(h);
    assert.ok(h.key(expand)?.consume);
    assert.equal(h.tui.getFocusedComponent(), h.reader);
    h.key(key);
    assert.deepEqual(h.tui.editorKeys, [], 'must not reach the main editor');
    await tick();
    assert.equal(h.reader, undefined);
    assert.deepEqual(h.pasted, name === 'typing' ? [key] : []);
    if (name === 'Esc') {
      assert.ok(h.key(esc)?.consume);
      assert.match(view(h), /paragraph 100/);
    }
    assert.ok(h.key(expand)?.consume);
    await tick();
    assert.ok(h.reader);
    h.key('q');
    assert.equal(h.reader, undefined);
  });
}

test('Esc closing a refocused reader shields a busy main turn even with the panel hidden', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const h = harness(undefined, () => assistant(long));
  h.tui.mode = 'fullscreen';
  h.busy(true);
  await ask(h, 'long');
  view(h);
  h.key(esc);
  assert.equal(h.widget, undefined);
  t.mock.timers.tick(600);
  const done = h.ask('');
  assert.match(read(h), /iside/);
  h.tui.outside = true;
  assert.equal(h.tui.getFocusedComponent(), h.editor);
  h.key(esc);
  await done;
  assert.equal(h.reader, undefined);
  t.mock.timers.tick(490);
  assert.ok(h.key(esc)?.consume);
  t.mock.timers.tick(500);
  assert.equal(h.key(esc), undefined);
});

for (const [name, input] of [['End', '\x1b[F'], ['PgDn', '\x1b[6~'], ['PgUp', '\x1b[5~']]) {
  test(name + ' before the first frame navigates from the latest turn', async () => {
    const h = harness(undefined, () => assistant(long));
    await ask(h, 'first'); await ask(h, 'latest');
    view(h);
    h.key(expand);
    h.key(input);
    const body = read(h);
    assert.doesNotMatch(body, /› first|› latest/);
    assert.match(body, name === 'PgDn' ? /paragraph 12[0-9]/ : /paragraph 189/);
    h.key(esc);
  });
}

test('bracketed paste handles tmux CSI-u line breaks and indentation without submitting', async () => {
  const h = harness();
  await ask(h, 'first');
  const done = h.ask('');
  h.key('\x1b[200~a\x1b[109;5u\x1b[106;5u\x1b[105;5ub\x1b[74;5uc\x1b[201~');
  await done;
  assert.deepEqual(h.pasted, ['a\n    b\nc']);
  assert.deepEqual([h.users, h.relays], [[], []]);
});

test('reader starts at the latest question; Escape does not propagate and typing returns to the editor', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const h = harness(undefined, () => assistant(long));
  await ask(h, 'first'); await ask(h, 'next');
  let done = h.ask('');
  assert.match(read(h), /next/);
  assert.doesNotMatch(read(h), /first/);
  h.key('\x1b[H');
  assert.match(read(h), /first/);
  h.key(esc); await done;
  assert.ok(h.key(esc)?.consume);
  assert.match(view(h), /next/);
  done = h.ask(''); h.key('中'); await done;
  done = h.ask(''); h.key('\x1b[200~/iside next\nline\x1b[201~'); await done;
  done = h.ask(''); h.key('\x1b[200~line 1\r\n\tline 2\rline 3\x1b[201~'); await done;
  assert.deepEqual(h.pasted, ['中', '/iside next\nline', 'line 1\n    line 2\nline 3']);
  assert.equal(h.requests.length, 2);
  assert.deepEqual([h.users, h.relays], [[], []]);
});

test('read the stream as it grows; closing via the expansion key leaves Esc available to stop it', async t => {
  const { h } = live(t);
  await ask(h, 'still running');
  const done = h.ask('');
  assert.match(read(h), /partial text/);
  h.key(expand); await done;
  assert.ok(h.key(esc)?.consume);
  assert.ok(h.requests[0].options.signal.aborted);
  const stopped = h.ask('');
  assert.match(read(h), /partial text[\s\S]*stopped/);
  h.key('\r'); await stopped;
  await h.ask('--clear');
  assert.equal(h.widget, undefined);
  await h.ask('');
  assert.match(h.warnings.at(-1)[0], /Ask with/);
});

test('cannot expand a stale panel after a context edit or a model change', async () => {
  const h = harness(undefined, () => assistant(long));
  const id = h.sm.appendMessage(assistant('context'));
  await ask(h, 'older');
  view(h);
  h.sm.appendContextEdit(id, null);
  h.key(expand);
  assert.equal(h.reader, undefined);
  assert.equal(h.widget, undefined);
  await ask(h, 'newer');
  const done = h.ask('');
  h.emit('model_select'); await done;
  assert.equal(h.reader, undefined);
  assert.equal(h.widget, undefined);
});

test('respect a remapped or disabled expand key; a branch change dismisses the active reader', async t => {
  t.after(() => keys.setUserBindings({}));
  keys.setUserBindings({ 'app.tools.expand': ['ctrl+g'] });
  const h = harness(undefined, () => assistant(long));
  await ask(h, 'test');
  assert.match(view(h), /ctrl\+g/);
  assert.equal(h.key(expand), undefined);
  assert.ok(h.key('\x07')?.consume);
  assert.ok(h.reader);
  h.emit('session_tree');
  assert.equal(h.reader, undefined);
  assert.equal(h.widget, undefined);
  keys.setUserBindings({ 'app.tools.expand': [] });
  await ask(h, 'test');
  assert.doesNotMatch(view(h), /ctrl\+o/);
  assert.equal(h.key(expand), undefined);
  assert.equal(h.key('\x07'), undefined);
});
