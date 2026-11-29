import { FleetingApi } from "./api";
import { INVALID_KEY_MESSAGE, OLD_KEY_MESSAGE, deriveKeys, parseConnectionKey } from "./crypto";

export const KEY_MISMATCH_MESSAGE =
	"This key doesn't match your account's encryption key. Make a new connection key in the Fleeting Notes app (Settings → Obsidian).";
export const KEY_OUT_OF_DATE_MESSAGE =
	"Some notes can't be decrypted: the encryption key is out of date. Make a new connection key in the Fleeting Notes app (Settings → Obsidian).";

export class KeyMismatchError extends Error {
	constructor() {
		super(KEY_MISMATCH_MESSAGE);
		this.name = "KeyMismatchError";
	}
}

/**
 * "Test connection": checks the token with the server and that the pasted encryption key
 * belongs to the account (by comparing key IDs; the key itself is never sent).
 */
export async function testConnection(
	serverUrl: string,
	connectionKey: string,
	describe: (e: unknown) => string,
): Promise<{ ok: boolean; message: string }> {
	const p = parseConnectionKey(connectionKey);
	if (!p.ok) {
		if (p.reason === "empty") return { ok: false, message: "Enter a connection key first." };
		return { ok: false, message: p.reason === "old" ? OLD_KEY_MESSAGE : INVALID_KEY_MESSAGE };
	}
	try {
		const keys = await deriveKeys(p.K);
		const who = await new FleetingApi(serverUrl, p.token).whoami();
		if (who.kid !== keys.kid) return { ok: false, message: KEY_MISMATCH_MESSAGE };
		return {
			ok: true,
			message: `Connected as ${who.email} (${who.kind}${who.label ? `, “${who.label}”` : ""}). End-to-end encryption key matches.`,
		};
	} catch (e) {
		return { ok: false, message: describe(e) };
	}
}
