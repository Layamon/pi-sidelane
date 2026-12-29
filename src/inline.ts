import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { questionContext, type Exchange } from "./question.ts";

const widget = "sidelane:inline";
const clean = (s: string) => stripTerminalSequences(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");

async function read(ctx: ExtensionContext, turns: Exchange[]) {
	if (!turns.length) return ctx.ui.notify("Ask with /iside <question>.", "info");
	const history = turns.map(t => `› ${clean(t.question)}\n\n${clean(t.answer)}`).join("\n\n");
	if (ctx.mode !== "tui") return ctx.ui.notify(history, "info");
	await ctx.ui.custom<void>((tui, theme, _keys, done) => {
		let top = Infinity, end = 0, height = 1, prevWidth = 0;
		let lines: string[] = [];
		return {
			render(width) {
				if (width !== prevWidth) {
					lines = wrapTextWithAnsi(history, Math.max(1, width));
					prevWidth = width;
				}
				height = Math.max(1, tui.terminal.rows - 5);
				end = Math.max(0, lines.length - height);
				top = Math.min(top, end);
				const title = `iside · ${top + 1}–${Math.min(lines.length, top + height)}/${lines.length} · ↑↓ PgUp PgDn · Esc close`;
				return [theme.fg("accent", truncateToWidth(title, width)), ...lines.slice(top, top + height)];
			},
			handleInput(data) {
				if (matchesKey(data, "escape") || matchesKey(data, "enter") || data === "q") return done();
				if (matchesKey(data, "up")) top--;
				if (matchesKey(data, "down")) top++;
				if (matchesKey(data, "pageUp")) top -= height;
				if (matchesKey(data, "pageDown")) top += height;
				if (matchesKey(data, "home")) top = 0;
				if (matchesKey(data, "end")) top = end;
				top = Math.max(0, Math.min(top, end));
				tui.requestRender();
			},
			invalidate() { prevWidth = 0; },
		};
	});
}

export function registerInline(pi: ExtensionAPI) {
	let turns: Exchange[] = [];
	let scope = "";
	let pending: AbortController | undefined;
	let detach: (() => void) | undefined;
	let usage: Parameters<ExtensionAPI["appendUsage"]>[0][] = [];

	function identity(ctx: ExtensionContext) {
		const sm = ctx.sessionManager;
		return JSON.stringify([sm.getSessionId(), ctx.model?.provider, ctx.model?.id,
			sm.getBranch().filter(e => e.type === "context_edit").map(e => e.id)]);
	}
	function stop() {
		const request = pending;
		pending = undefined;
		request?.abort();
	}
	function reset(ctx: ExtensionContext) {
		stop();
		turns = [];
		scope = "";
		if (ctx.hasUI) ctx.ui.setWidget(widget, undefined);
	}
	function flush(ctx: ExtensionContext) {
		// Appending accounting changes the leaf. Don't invalidate an active cut.
		if (!ctx.isIdle()) return;
		for (const record of usage.splice(0)) pi.appendUsage(record);
	}
	pi.on("agent_settled", (_, ctx) => flush(ctx));
	pi.on("session_tree", (_, ctx) => reset(ctx));
	pi.on("session_start", (_, ctx) => {
		detach?.();
		reset(ctx);
		if (ctx.mode === "tui") detach = ctx.ui.onTerminalInput(data => {
			if (pending && matchesKey(data, "escape")) {
				stop();
				ctx.ui.setWidget(widget, undefined);
				return { consume: true };
			}
		});
	});
	pi.on("session_shutdown", (_, ctx) => {
		detach?.();
		detach = undefined;
		reset(ctx);
		flush(ctx);
		usage = [];
	});

	async function ask(ctx: ExtensionContext, question: string, request: AbortController) {
		const model = ctx.model!;
		let answer = "";
		let lastRender = 0;
		function show(working: boolean) {
			if (ctx.mode !== "tui") {
				if (!working) ctx.ui.notify(clean(answer), "info");
				return;
			}
			const preview = clean(answer.slice(-3000));
			const heading = `iside · ${working ? "Esc to cancel" : "/iside to read · /iside --clear"} · ${clean(question).split("\n")[0]}`;
			ctx.ui.setWidget(widget, (_tui, theme) => ({
				render(width) {
					return [theme.fg("accent", truncateToWidth(heading, width)),
						...wrapTextWithAnsi(preview || "…", Math.max(1, width)).slice(-6)];
				},
				invalidate() {},
			}));
		}
		try {
			const context = questionContext(ctx, turns, question);
			show(true);
			// Direct provider stream only: no agent loop and no tool dispatcher.
			const stream = ctx.modelRegistry.streamSimple(model, context, {
				signal: request.signal,
				reasoning: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
			});
			for await (const event of stream) {
				if (pending !== request) return;
				if (event.type === "text_delta") {
					answer += event.delta;
					if (Date.now() - lastRender >= 60) { show(true); lastRender = Date.now(); }
				}
			}
			const result = await stream.result();
			if (pending !== request) return;
			if (identity(ctx) !== scope) return reset(ctx);
			if (result.usage) {
				usage.push({ kind: "iside", provider: result.provider, model: result.responseModel ?? result.model, usage: result.usage });
				flush(ctx);
			}
			if (result.stopReason === "toolUse" || result.content.some(c => c.type === "toolCall")) {
				ctx.ui.setWidget(widget, undefined);
				return ctx.ui.notify("/iside cannot run tools. Nothing was executed. Use /side for independent work.", "warning");
			}
			answer = result.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n").trim();
			if (!answer || result.stopReason !== "stop") throw new Error("Incomplete response");
			turns = [...turns.slice(-7), { question, answer }];
			show(false);
		} catch {
			if (pending !== request) return;
			ctx.ui.setWidget(widget, undefined);
			ctx.ui.notify("Inline answer unavailable. Check the model and context, then retry /iside.", "warning");
		} finally {
			if (pending === request) pending = undefined;
		}
	}

	pi.registerCommand("iside", {
		description: "Ask inline without tools, read prior answers, or --clear to forget them",
		async handler(args, ctx) {
			if (!ctx.hasUI) throw new Error("/iside needs interactive Pi");
			const question = args.trim();
			if (question === "--clear") return reset(ctx);
			const current = identity(ctx);
			if (scope !== current) { reset(ctx); scope = current; }
			if (pending) return ctx.ui.notify("An inline question is in progress. Wait or cancel it first.", "info");
			if (!question) return read(ctx, turns);
			if (!ctx.model) return ctx.ui.notify("Select a model first.", "warning");
			pending = new AbortController();
			void ask(ctx, question, pending);
		},
	});
}
