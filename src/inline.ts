import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, matchesKey, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { answerPanel, clean, reader, type Reply } from "./panel.ts";
import { questionContext } from "./question.ts";

const widget = "sidelane:inline";

// Pi 1.12 exposes focus on its renderers, not on the common TUI interface.
// Leave dialogs, selectors, and the editor's autocomplete in charge of Esc.
type Editor = { actionHandlers?: unknown; isShowingAutocomplete?(): boolean; keybindings?: KeybindingsManager };
function editor(tui: TUI): Editor | undefined {
	const ui = tui as TUI & { getFocusedComponent?(): Editor | null };
	if (!ui.getFocusedComponent) return ui.hasOverlay() ? undefined : {};
	const target = ui.getFocusedComponent();
	if (target?.actionHandlers instanceof Map && !target.isShowingAutocomplete?.()) return target;
}

export function registerInline(pi: ExtensionAPI) {
	let turns: Reply[] = [];
	// A stopped stream remains readable, but is never used as an answer
	// in a later request. Only completed exchanges enter turns.
	let partial: Reply | undefined;
	let panel: ReturnType<typeof answerPanel> | undefined;
	let tui: TUI | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let closeReader: (() => void) | undefined;
	let escAt = -Infinity;
	let scope = "";
	let pending: AbortController | undefined;
	let detach: (() => void) | undefined;
	let usage: Parameters<ExtensionAPI["appendUsage"]>[0][] = [];

	function identity(ctx: ExtensionContext) {
		const sm = ctx.sessionManager;
		return JSON.stringify([sm.getSessionId(), ctx.model?.provider, ctx.model?.id,
			sm.getBranch().filter(e => e.type === "context_edit").map(e => e.id)]);
	}
	function endAnimation() {
		clearInterval(timer);
		timer = undefined;
		tui?.requestRender();
	}
	function stop() {
		const request = pending;
		pending = undefined;
		if (partial) partial.state = "stopped";
		request?.abort();
		endAnimation();
	}
	function hide(ctx: ExtensionContext) {
		panel = undefined;
		if (ctx.mode === "tui") ctx.ui.setWidget(widget, undefined);
	}
	function reset(ctx: ExtensionContext) {
		closeReader?.();
		stop();
		hide(ctx);
		tui = undefined;
		partial = undefined;
		escAt = -Infinity;
		turns = [];
		scope = "";
	}
	function read(ctx: ExtensionContext) {
		if (closeReader) return;
		if (scope !== identity(ctx)) return reset(ctx);
		const visible = partial ? [...turns, partial] : turns;
		if (!visible.length) return ctx.ui.notify("Ask with /iside <question>.", "info");
		if (ctx.mode !== "tui") {
			return ctx.ui.notify(visible.map(t => `› ${clean(t.question)}\n\n${clean(t.answer)}`).join("\n\n"), "info");
		}
		const ui = tui;
		const target = ui && editor(ui);
		if (!ui || !target) return;
		try {
			// Mount synchronously. Fullscreen checks viewport keys before
			// extension listeners, even within the same read as the opener.
			// This is our own overlay; reset closes it on reload or navigation.
			const close = (text?: string, escape = false) => {
				if (closeReader !== close) return;
				if (escape) escAt = Date.now();
				closeReader = undefined;
				handle.hide();
				if (text && editor(ui)) ctx.ui.pasteToEditor(text);
			};
			const overlay = reader(ui, ctx.ui.theme, target.keybindings ?? getKeybindings(), visible, close);
			const handle = ui.showOverlay(overlay, { width: "90%", maxHeight: "85%", anchor: "center" });
			closeReader = close;
		} catch {
			ctx.ui.notify("Could not open the inline reader.", "warning");
		}
	}
	function flush(ctx: ExtensionContext) {
		// Appending accounting changes the leaf. Don't invalidate an active cut.
		if (!ctx.isIdle()) return;
		for (const record of usage.splice(0)) pi.appendUsage(record);
	}
	pi.on("agent_settled", (_, ctx) => flush(ctx));
	pi.on("session_tree", (_, ctx) => reset(ctx));
	pi.on("model_select", (_, ctx) => reset(ctx));
	pi.on("session_start", (_, ctx) => {
		detach?.();
		reset(ctx);
		if (ctx.mode === "tui") detach = ctx.ui.onTerminalInput(data => {
			if (!tui || closeReader || isKeyRelease(data)) return;
			const escape = matchesKey(data, "escape");
			if (!escape && !panel?.expandable) return;
			const target = editor(tui);
			if (!target) return;
			if (escape) {
				const now = Date.now();
				// Even after closing, a held or doubled Esc must not reach Pi's
				// main interrupt handler. A fresh press belongs to Pi again.
				if (now - escAt >= 500) {
					if (!panel) return;
					if (pending) stop();
					else hide(ctx);
				}
				escAt = now;
				return { consume: true };
			}
			if ((target.keybindings ?? getKeybindings()).matches(data, "app.tools.expand")) {
				read(ctx);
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
		const reply: Reply = { question, answer: "", state: "streaming" };
		try {
			const context = questionContext(ctx, turns, question);
			partial = reply;
			if (ctx.mode === "tui") {
				escAt = -Infinity;
				ctx.ui.setWidget(widget, (ui, theme) => {
					tui = ui;
					const keys = editor(ui)?.keybindings ?? getKeybindings();
					panel = answerPanel(ui, theme, reply, turns.at(-1)?.question, () => ctx.isIdle(),
						keys, () => read(ctx), () => { stop(); hide(ctx); });
					return panel;
				});
				// One widget per question. Batch deltas with the spinner tick.
				timer = setInterval(() => tui?.requestRender(), 90);
				timer.unref?.();
			}
			// Direct provider stream only: no agent loop and no tool dispatcher.
			const stream = ctx.modelRegistry.streamSimple(model, context, {
				signal: request.signal,
				reasoning: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
			});
			for await (const event of stream) {
				if (pending !== request) return;
				if (event.type === "text_delta") reply.answer += event.delta;
			}
			const result = await stream.result();
			if (pending !== request) return;
			if (identity(ctx) !== scope) return reset(ctx);
			if (result.usage) {
				usage.push({ kind: "iside", provider: result.provider, model: result.responseModel ?? result.model, usage: result.usage });
				flush(ctx);
			}
			if (result.stopReason === "toolUse" || result.content.some(c => c.type === "toolCall")) {
				return ctx.ui.notify("/iside cannot run tools. Nothing was executed. Use /side for independent work.", "warning");
			}
			const answer = result.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n").trim();
			if (!answer || result.stopReason !== "stop") throw new Error("Incomplete response");
			reply.answer = answer;
			reply.state = "done";
			partial = undefined;
			turns = [...turns.slice(-7), reply];
			if (ctx.mode !== "tui") ctx.ui.notify(clean(answer), "info");
		} catch {
			if (pending !== request) return;
			ctx.ui.notify("Inline answer unavailable. Check the model and context, then retry /iside.", "warning");
		} finally {
			if (pending === request) {
				pending = undefined;
				endAnimation();
				if (reply.state !== "done") {
					closeReader?.();
					partial = undefined;
					hide(ctx);
				}
			}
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
			if (!question) return read(ctx);
			if (pending) return ctx.ui.notify("An inline question is in progress. Wait or cancel it first.", "info");
			if (!ctx.model) return ctx.ui.notify("Select a model first.", "warning");
			pending = new AbortController();
			void ask(ctx, question, pending);
		},
	});
}
