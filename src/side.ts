import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cloneBranch, sideOrigin } from "./clone.ts";
import { post, registerInbox } from "./inbox.ts";

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const promptFile = (session: string) => session + ".sidelane-prompt";

// Don't substitute an inherited, incomplete, hidden or superseded answer.
function lastAnswer(ctx: ExtensionContext, origin: NonNullable<ReturnType<typeof sideOrigin>>) {
	if (!ctx.isIdle()) return;
	const { branch, entry } = origin;
	const source = branch.slice(branch.indexOf(entry) + 1).findLast(e => e.type === "message" &&
		(e.message.role === "assistant" || e.message.role === "user"));
	if (!source) return;
	const row = ctx.sessionManager.buildSessionProjection().entries.find(r => r.sourceEntry.id === source.id);
	const answer = row?.messages.find(m => m.role === "assistant");
	if (answer?.stopReason !== "stop" || ("excludeFromContext" in answer && answer.excludeFromContext)) return;
	return answer.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n\n").trim();
}

function send(ctx: ExtensionContext, text: string) {
	const sm = ctx.sessionManager;
	const origin = sideOrigin(sm);
	const parent = sm.getHeader()?.parentSession;
	if (!parent || !origin) return ctx.ui.notify("Use /side --send in a side session.", "warning");
	const message = text || lastAnswer(ctx, origin);
	if (!message) return ctx.ui.notify("No completed side answer available. Use /side --send <text>.", "warning");
	post(origin.parentId, parent, sm.getSessionId(), message);
	ctx.ui.notify("Queued for the parent as a follow-up. If offline, resume the parent to receive it.", "info");
}

function start(pi: ExtensionAPI, ctx: ExtensionContext) {
	const sm = ctx.sessionManager;
	const file = sm.getSessionFile();
	if (!file || process.env.PI_SIDELANE_START !== sm.getSessionId() || !sideOrigin(sm)) {
		return ctx.ui.notify("No pending side prompt for this session.", "warning");
	}
	delete process.env.PI_SIDELANE_START;
	const text = readFileSync(promptFile(file), "utf8");
	// Consume before submitting. A reload must not submit the prompt again.
	unlinkSync(promptFile(file));
	pi.sendUserMessage(text, { deliverAs: "followUp", expandPromptTemplates: false });
}

export function registerSide(pi: ExtensionAPI) {
	const ensureInbox = registerInbox(pi);
	pi.registerCommand("side", {
		description: "Open a side session [prompt], or --send [text] back as a follow-up",
		async handler(args, ctx) {
			if (!ctx.hasUI) throw new Error("/side needs interactive Pi");
			const command = args.trim();
			if (/^--send(?:\s|$)/.test(command)) return send(ctx, command.slice(6).trim());
			if (command === "--start") return start(pi, ctx);
			if (command.startsWith("--") && !/^--(?:\s|$)/.test(command)) {
				return ctx.ui.notify("Use /side [prompt], /side --send [text], or /side -- <literal prompt>.", "warning");
			}
			const question = command.replace(/^--(?:\s+|$)/, "");
			ensureInbox(ctx);
			const { file, id } = cloneBranch(ctx.sessionManager);
			const argv = ["env", `PI_CODING_AGENT_DIR=${getAgentDir()}`];
			if (question) {
				// Do not pass questions through shell parsing, argv, @file or /command expansion.
				writeFileSync(promptFile(file), question, { mode: 0o600, flag: "wx" });
				argv.push(`PI_SIDELANE_START=${id}`);
			}
			argv.push("pi", "--session", file, "--name", `side:${id.slice(-8)}`);
			if (question) argv.push("/side --start");
			const pane = ctx.mode === "tui" && process.env.TMUX && process.env.TMUX_PANE;
			if (pane) {
				const result = await pi.exec("tmux", ["split-window", "-h", "-d", "-t", pane,
					"-c", ctx.cwd, "-P", "-F", "#{pane_id}", ...argv]);
				if (result.code === 0) {
					ctx.ui.notify(`Side opened on the right (${result.stdout.trim()}). Return results with /side --send.`, "info");
					return;
				}
				ctx.ui.notify("tmux couldn't open the pane. The copy is available below.", "warning");
			}
			ctx.ui.notify(`Open in another terminal:\ncd ${quote(ctx.cwd)} && ${argv.map(quote).join(" ")}`, "info");
		},
	});
}
