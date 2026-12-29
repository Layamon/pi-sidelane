import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInline } from "./inline.ts";
import { registerSide } from "./side.ts";

export default function sidelane(pi: ExtensionAPI) {
	registerInline(pi);
	registerSide(pi);
}
