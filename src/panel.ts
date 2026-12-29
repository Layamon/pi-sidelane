import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	decodePrintableKey, isKeyRelease, Markdown, matchesKey, stripTerminalSequences, truncateToWidth,
	visibleWidth, wrapTextWithAnsi, type Component, type KeybindingsManager, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { Exchange } from "./question.ts";

export type Reply = Exchange & { state: "streaming" | "stopped" | "done" };
export const clean = (text: string) => stripTerminalSequences(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ");
const heading = (text: string) => clean(text).replace(/\s+/g, " ").trim();
const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const inner = (width: number) => Math.max(1, width - 4);
const closeable = (tui: TUI, width: number) => tui.mode === "fullscreen" && width >= 20;

// Keep Pi's Markdown cache across animation frames. Never feed terminal
// controls from a reply to the renderer, even on an incomplete code fence.
function markdown() {
	let last: string | undefined;
	const md = new Markdown("", 0, 0, getMarkdownTheme());
	return {
		lines(text: string, width: number): readonly string[] {
			if (text !== last) {
				md.setText(clean(text));
				last = text;
			}
			try {
				if (width >= 4) return md.render(width);
			} catch { /* An incomplete reply can still be read as plain text. */ }
			return wrapTextWithAnsi(clean(text), width);
		},
		invalidate: () => md.invalidate(),
	};
}

function frame(tui: TUI, theme: Theme, width: number, title: string, body: readonly string[], hint: string, busy = false) {
	if (width < 5) return width > 0 ? [truncateToWidth(title, width)] : [];
	const edge = (s: string) => theme.fg(busy ? "borderAccent" : "borderMuted", s);
	const mark = closeable(tui, width) ? theme.fg("dim", " ✕ ") + edge("─") : "";
	const bar = (left: string, label: string, right: string) => {
		const space = width - 2 - visibleWidth(right);
		const text = truncateToWidth(` ${label} `, space, "…");
		return edge(left + "─") + theme.fg("muted", text) + edge("─".repeat(Math.max(0, space - visibleWidth(text)))) + right;
	};
	const out = [bar("╭", title, mark + edge("╮"))];
	for (const line of body) {
		const text = truncateToWidth(line, inner(width));
		out.push(edge("│") + " " + text + " ".repeat(Math.max(0, inner(width) - visibleWidth(text))) + " " + edge("│"));
	}
	out.push(bar("╰", hint, edge("╯")));
	return out;
}

// Mouse positions are local to the component, not the terminal. Consume
// the press as well as the click so that the renderer targets this widget.
function hit(event: TuiMouseEvent, tui: TUI, close: () => void, scroll: (n: number) => void, more?: () => void) {
	if (tui.mode !== "fullscreen") return;
	if (event.type === "wheel") {
		scroll(event.wheelDelta ?? 0);
		return { handled: true };
	}
	if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return;
	const { width, x, y } = event;
	const action = closeable(tui, width) && y === 0 && x >= width - 5 && x <= width - 3 ? close : more;
	if (!action) return;
	if (event.type === "click") action();
	return { handled: true };
}

// A shortcut (or the bare reader command) must fit as a whole. In
// particular, any text after "/iside " would submit a new question.
function expandHint(keys: KeybindingsManager, room: number, reserve = 0) {
	const bindings = keys.getKeys("app.tools.expand");
	const labels = [bindings.join("/"), ...bindings];
	const fit = (space: number) => labels.find(s => s && visibleWidth(s) <= space);
	// Keep the Esc action alongside one binding before adding alternatives.
	return fit(room - reserve) ?? fit(room) ?? (room >= 6 ? "/iside" : "…");
}

export function answerPanel(tui: TUI, theme: Theme, reply: Reply, previous: string | undefined,
	idle: () => boolean, keys: KeybindingsManager, open: () => void, close: () => void) {
	const question = heading(reply.question);
	const after = previous && "after: " + heading(previous);
	const md = markdown();
	let linkRow = -1, linkStart = 2, linkWidth = 0;
	let offset: number | undefined;
	let top = 0, max = 0;
	// A buffered table row can reflow the entire answer. Freeze the last
	// painted Markdown on stop, but let the reader show all received text.
	let painted = "";
	const buffered = () => reply.state === "stopped" && painted !== reply.answer;
	return {
		get expandable() { return max > 0 || buffered(); },
		render(width: number) {
			const busy = reply.state === "streaming";
			if (reply.state !== "stopped" || !painted) painted = reply.answer;
			const rows = tui.terminal.rows;
			const height = idle() ? Math.max(4, rows - 10) : Math.floor(rows / 2);
			const title = (busy ? spinner[Math.floor(Date.now() / 90) % spinner.length] + " " : "") + question;
			let footer = busy ? "Esc stop" : reply.state === "stopped" ? "stopped · Esc close" : "Esc close";
			const body: string[] = [];
			if (after && height >= 6) body.push(theme.fg("dim", after));
			const room = Math.max(1, height - 2 - body.length);
			const lines = painted ? md.lines(painted, inner(width)) : [theme.fg("dim", busy ? "Waiting for answer…" : "…")];
			linkRow = -1;
			if (lines.length <= room) {
				offset = undefined;
				top = max = 0;
				body.push(...lines);
			} else {
				// Keep one row for navigation. On stop, stay on the last
				// painted lines even if more deltas arrived between frames.
				const page = room >= 3 ? room - 1 : room;
				max = lines.length - page;
				top = Math.min(offset ?? (busy ? max : reply.state === "done" ? 0 : top), max);
				body.push(...lines.slice(top, top + page));
				if (page < room) {
					const key = expandHint(keys, inner(width));
					const counts = (compact: boolean) => {
						const count = (n: number) => compact ? String(n) : `${n} more ${n === 1 ? "line" : "lines"}`;
						return [top && `↑ ${count(top)}`, top < max && `↓ ${count(max - top)}`, key].filter(Boolean).join(" · ");
					};
					let label = counts(false);
					if (visibleWidth(label) > inner(width)) label = counts(true);
					if (visibleWidth(label) > inner(width)) label = key;
					const index = top ? body.length - page : body.length;
					linkRow = index + 1;
					linkStart = 2;
					linkWidth = visibleWidth(label);
					body.splice(index, 0, theme.fg("dim", label));
				}
			}
			if ((max > 0 || buffered()) && linkRow < 0) {
				// No spare navigation row. Only the hint, not Esc, opens the reader.
				const space = width - 5;
				const prefix = `${footer} · `;
				const key = expandHint(keys, space, visibleWidth(prefix));
				const hint = visibleWidth(prefix + "more · " + key) <= space ? "more · " + key : key;
				const left = visibleWidth(prefix + hint) <= space ? prefix : "";
				footer = left + hint;
				linkRow = body.length + 1;
				linkStart = 3 + visibleWidth(left);
				linkWidth = visibleWidth(hint);
			}
			return frame(tui, theme, width, title, body, footer, busy).slice(0, height);
		},
		handleMouse(event: TuiMouseEvent) {
			const link = event.y === linkRow && event.x >= linkStart && event.x < linkStart + linkWidth;
			return hit(event, tui, close, delta => {
				top = Math.max(0, Math.min(max, top + delta));
				offset = reply.state === "streaming" && top === max ? undefined : top;
			}, link ? open : undefined);
		},
		invalidate: md.invalidate,
	};
}

function pasteText(input: string) {
	// tmux can encode controls as CSI-u Ctrl+letter inside bracketed paste.
	const text = input.replace(/\x1b\[(\d+);5u/g, (sequence, code) => {
		const letter = Number(code);
		if (letter === 73 || letter === 105) return "\t";
		if (letter === 74 || letter === 106) return "\n";
		if (letter === 77 || letter === 109) return "\r";
		return sequence;
	});
	return clean(text.replace(/\r\n?/g, "\n").replace(/\t/g, "    "));
}

export function reader(tui: TUI, theme: Theme, keys: KeybindingsManager, turns: Reply[],
	close: (text?: string, escape?: boolean) => void): Component {
	const answers = turns.map(() => markdown());
	let offset: number | undefined;
	// A key may arrive before layout has established the page height
	// or the latest turn's position. Apply moves in order at render time.
	const moves: (number | "pageUp" | "pageDown")[] = [];
	function move(delta: number | "pageUp" | "pageDown") {
		moves.push(delta);
		tui.requestRender();
	}
	return {
		render(width) {
			const lines: string[] = [];
			let latest = 0;
			for (const [i, turn] of turns.entries()) {
				if (i) lines.push("");
				latest = lines.length;
				for (const line of wrapTextWithAnsi("› " + clean(turn.question), inner(width))) lines.push(theme.fg("accent", line));
				lines.push("");
				for (const line of answers[i].lines(turn.answer, inner(width))) lines.push(line);
				if (turn.state !== "done") lines.push(theme.fg("dim", turn.state === "stopped" ? "stopped" : "…"));
			}
			const height = Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 2);
			const max = Math.max(0, lines.length - height);
			offset = Math.min(offset ?? latest, max);
			for (const step of moves) {
				const delta = step === "pageUp" ? -height : step === "pageDown" ? height : step;
				offset = Math.max(0, Math.min(max, offset + delta));
			}
			moves.length = 0;
			const range = max ? ` · ${offset + 1}–${Math.min(lines.length, offset + height)}/${lines.length}` : "";
			return frame(tui, theme, width, "iside", lines.slice(offset, offset + height), `Esc close · ↑↓ PgUp PgDn${range}`);
		},
		handleInput(data) {
			if (isKeyRelease(data)) return;
			// Pi can restore focus after its input listeners ran. Start the
			// repeat guard only when the reader actually receives Esc.
			if (matchesKey(data, "escape")) return close(undefined, true);
			if (matchesKey(data, "enter") || data === "q" || keys.matches(data, "app.tools.expand")) return close();
			if (matchesKey(data, "up")) return move(-1);
			if (matchesKey(data, "down")) return move(1);
			if (matchesKey(data, "pageUp")) return move("pageUp");
			if (matchesKey(data, "pageDown")) return move("pageDown");
			if (matchesKey(data, "home")) return move(-Infinity);
			if (matchesKey(data, "end")) return move(Infinity);
			if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) return close(pasteText(data.slice(6, -6)));
			const typed = decodePrintableKey(data) ?? (/^[^\x00-\x1f\x7f-\x9f]+$/.test(data) ? data : undefined);
			if (typed) close(typed);
		},
		handleMouse: event => hit(event, tui, close, move),
		invalidate: () => answers.forEach(md => md.invalidate()),
	};
}
