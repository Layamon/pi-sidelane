// Shared wire format for a full active-branch copy. This is an integrity
// check for our own exports, not authentication of arbitrary session files.
import { openSync, closeSync, writeSync, unlinkSync, mkdirSync, statSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import type { ExtensionContext, SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";

// Keep the original marker names so existing branches survive upgrades.
export const SIDE_ORIGIN = "pi-aside:side-origin";
const MOVE_ORIGIN = "pi-aside:move-origin";
type Origin = { sideId: string; parentId: string; parentRef: string; count: number; seal: string };

// A session may use an explicit path or a non-UUID id. Bind the actual
// header reference; do not infer a session identity from its basename.
function reference(path?: string) {
	return createHash("sha256").update(path ?? "").digest("hex");
}

function stamp(branch: readonly SessionEntry[], count: number, sideId: string, parentId: string, parentRef: string) {
	if (!parentId || !sideId || parentId === sideId) throw new Error("Invalid clone identity");
	const hash = createHash("sha256").update(JSON.stringify([1, sideId, parentId, parentRef, count]));
	let previous: string | null = null;
	for (let i = 0; i < count; i++) {
		const e = branch[i];
		if (e.parentId !== previous) throw new Error("Incomplete fork branch");
		hash.update("\n").update(JSON.stringify(e));
		previous = e.id;
	}
	return hash.digest("hex");
}

function originFor(header: SessionHeader, parentId: string, branch: readonly SessionEntry[]): SessionEntry {
	const count = branch.length;
	const parentRef = reference(header.parentSession);
	const data: Origin = { sideId: header.id, parentId, parentRef, count, seal: stamp(branch, count, header.id, parentId, parentRef) };
	return { type: "custom", customType: SIDE_ORIGIN, id: randomUUID(),
		parentId: branch.at(-1)?.id ?? null, timestamp: header.timestamp, data };
}

/** A move of a previous slice is still a slice. Require a sealed copy at
 * every hop up to the owner of the checkpoint. Never open a parent file. */
export function fullClone(sm: ExtensionContext["sessionManager"], branch: SessionEntry[], cut?: SessionEntry, owner?: string): boolean {
	const header = sm.getHeader();
	if (!header?.parentSession || header.id !== sm.getSessionId()) return false;
	let child = header.id;
	const boundary = cut ? branch.findIndex(e => e.id === cut.id) : -1;
	if (cut && boundary < 0) return false;
	const edits = new Set(branch.flatMap(e => e.type === "context_edit" ? [e.targetId] : []));
	for (let i = branch.length - 1; i > boundary; i--) {
		const entry = branch[i];
		if (entry.type !== "custom" || (entry.customType !== SIDE_ORIGIN && entry.customType !== MOVE_ORIGIN)) continue;
		const data = entry.data as Origin;
		// Native clones/forks preserve ancestor markers but have no marker
		// of their own. Neither those nor old unsealed copies prove lineage.
		const direct = child === header.id && data?.parentRef === reference(header.parentSession);
		if (data?.sideId !== child) {
			if (direct) throw new Error("Invalid cloned prefix");
			return false;
		}
		if (!data.seal && data.count === undefined && !data.parentRef) return false;
		if ((child === header.id && !direct) || edits.has(entry.id) ||
			data.count !== i || entry.parentId !== (branch[i - 1]?.id ?? null) ||
			data.seal !== stamp(branch, i, child, data.parentId, data.parentRef)) {
			throw new Error("Invalid cloned prefix");
		}
		if (owner === undefined || data.parentId === owner) return true;
		child = data.parentId;
	}
	return false;
}

type Manager = ExtensionContext["sessionManager"];

/** Only the copy's own marker can route a reply; never infer it from a filename. */
export function sideOrigin(sm: Manager) {
	const branch = sm.getBranch();
	if (!fullClone(sm, branch)) return;
	const entry = branch.findLast(e => e.type === "custom" &&
		(e.customType === SIDE_ORIGIN || e.customType === MOVE_ORIGIN));
	if (entry?.type !== "custom" || entry.customType !== SIDE_ORIGIN) return;
	return { entry, parentId: (entry.data as Origin).parentId, branch };
}

// Capture just the active parent chain. Keep pre-compaction entries, edits,
// and IDs intact. The host projects this file; never feed raw entries to a model.
export function cloneBranch(sm: Manager) {
	const parentSession = sm.getSessionFile();
	// Pi reserves a path even before the first message. A side needs a
	// durable return address if the original window closes.
	if (!parentSession || !statSync(parentSession, { throwIfNoEntry: false })?.isFile()) {
		throw new Error("A saved session is required. Send a main message before opening a side.");
	}
	const branch = sm.getBranch();
	const child = SessionManager.create(sm.getCwd(), sm.getSessionDir(), { parentSession });
	const header = child.getHeader()!;
	const origin = originFor(header, sm.getSessionId(), branch);
	const file = child.getSessionFile()!;
	mkdirSync(child.getSessionDir(), { recursive: true, mode: 0o700 });
	const fd = openSync(file, "wx", 0o600);
	try {
		try {
			// Bound the extra allocation even when the complete branch is huge.
			for (const entry of [header, ...branch, origin]) {
				const buffer = Buffer.from(JSON.stringify(entry) + "\n");
				for (let pos = 0; pos < buffer.length;) {
					const written = writeSync(fd, buffer, pos, buffer.length - pos);
					if (!written) throw new Error("Incomplete session copy");
					pos += written;
				}
			}
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		unlinkSync(file);
		throw error;
	}
	return { file, id: header.id };
}
