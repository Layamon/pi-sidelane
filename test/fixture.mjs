import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import sidelane from '../src/index.ts';

export const text = text => ({ type: 'text', text });
export const user = content => ({ role: 'user', content, timestamp: 1 });
export const assistant = (value, stopReason = 'stop') => ({
  role: 'assistant', timestamp: 2, api: 'openai-completions', provider: 'demo', model: 'demo', stopReason,
  content: typeof value === 'string' ? [text(value)] : value,
  usage: { input: 2, output: 1, totalTokens: 3, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
export function sandbox(t) {
  const path = mkdtempSync(join(tmpdir(), 'sidelane-test-'));
  const before = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path;
  t.after(() => {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    rmSync(path, { recursive: true, force: true });
  });
  return path;
}
export async function until(f, label = 'condition') {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const result = f();
    if (result) return result;
    await delay(15);
  }
  throw Error('Timed out: ' + label);
}

export function harness(sm = SessionManager.inMemory(), responder = () => assistant('reply')) {
  const handlers = {}, commands = {}, requests = [], relays = [], users = [], usage = [], warnings = [];
  let idle = true, widget, key, reader;
  const editor = { actionHandlers: new Map(), isShowingAutocomplete: () => false };
  const tui = {
    mode: 'regular', terminal: { rows: 30 }, focus: editor, renders: 0,
    getFocusedComponent: () => tui.outside ? tui.focus : reader ?? tui.focus, hasOverlay: () => !!reader,
    requestRender: () => { tui.renders++; },
    editorKeys: [],
    showOverlay(component) {
      if (reader) throw Error('expected a single reader overlay');
      reader = component;
      return { hide() { if (reader === component) reader = undefined; } };
    },
  };
  const theme = { fg: (_, s) => s }; const pasted = [];
  const ctx = {
    cwd: sm.getCwd(), mode: 'tui', hasUI: true, sessionManager: sm, isIdle: () => idle,
    model: { id: 'demo', provider: 'demo', contextWindow: 64000 }, thinkingLevel: 'high',
    getContextUsage: () => ({ contextWindow: ctx.model.contextWindow }), hasPendingMessages: () => false,
    ui: {
      notify: (line, level) => warnings.push([line, level]),
      onTerminalInput: fn => { key = fn; return () => { key = undefined; }; },
      setWidget: (_, factory) => { widget = factory?.(tui, theme); },
      pasteToEditor: s => pasted.push(s),
      theme,
    },
    modelRegistry: {
      streamSimple(model, context, options) {
        requests.push({ model, context, options });
        const output = Promise.resolve(responder(options));
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text_delta', delta: 'partial text' };
            yield { type: 'done', message: await output };
          },
          result: () => output,
        };
      },
    },
  };
  const pi = {
    on: (type, fn) => (handlers[type] ??= []).push(fn),
    registerCommand: (name, command) => { commands[name] = command.handler; },
    appendUsage: record => usage.push(record),
    sendMessage: (m, opts) => {
      relays.push([m, opts]);
      sm.appendCustomMessageEntry(m.customType, m.content, m.display, m.details);
    },
    sendUserMessage: (...args) => users.push(args),
  };
  sidelane(pi);
  const emit = (type, event = {}) => handlers[type]?.forEach(fn => fn(event, ctx));
  emit('session_start');
  return { sm, ctx, pi, handlers, commands, requests, relays, users, usage, warnings, emit,
    ask: question => commands.iside(question, ctx), side: arg => commands.side(arg, ctx),
    busy: value => { idle = !value; }, key: data => {
      const result = key?.(data);
      if (!result?.consume && reader) {
        // Pi can restore overlay focus after its terminal listeners run.
        tui.outside = false;
        reader.handleInput(data);
      } else if (!result?.consume) tui.editorKeys.push(data);
      return result;
    },
    tui, editor, theme, pasted, get reader() { return reader; }, get widget() { return widget; },
    view: (width = 100) => widget?.render(width).join('\n') ?? '', close: () => emit('session_shutdown'),
  };
}
