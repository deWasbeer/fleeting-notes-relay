// End-to-end encryption (docs/API.md "Encryption"). Uses WebCrypto, which Obsidian has on
// desktop and mobile. The account key K never leaves this device; the server only sees `kid`,
// `ref` and the ciphertext.

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

/** WebCrypto of the window (Obsidian); the global `crypto` where there is no window (unit tests). */
export function webCrypto(): Crypto | undefined {
	if (typeof window !== "undefined" && window.crypto) return window.crypto;
	return typeof crypto !== "undefined" ? crypto : undefined;
}

function subtle(): SubtleCrypto {
	const c = webCrypto();
	if (!c || !c.subtle) throw new Error("This device has no WebCrypto; end-to-end encryption is not available");
	return c.subtle;
}

// ------------------------------------------------------------------ base64

/** Standard base64 (with padding). Chunked so a voice note of a few MB doesn't overflow the stack. */
export function b64Encode(bytes: Uint8Array): string {
	let s = "";
	const CHUNK = 0x8000;
	for (let i = 0; i < bytes.length; i += CHUNK) {
		s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
	}
	return btoa(s);
}

export function b64urlEncode(bytes: Uint8Array): string {
	return b64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes standard base64 and base64url, with or without padding. */
export function b64Decode(s: string): Uint8Array {
	let t = s.replace(/[\s]/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
	if (!/^[A-Za-z0-9+/]*$/.test(t) || t.length % 4 === 1) throw new Error("Invalid base64");
	while (t.length % 4) t += "=";
	const bin = atob(t);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

export function hex(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
	return s;
}

// --------------------------------------------------------- connection key

export type ParsedKey =
	| { ok: true; token: string; K: Uint8Array }
	| { ok: false; reason: "empty" | "old" | "invalid" };

export const OLD_KEY_MESSAGE =
	"This is an old connection key. Make a new one in the Fleeting Notes app (Settings → Obsidian).";
export const INVALID_KEY_MESSAGE =
	"This doesn't look like a connection key. Copy it again from the Fleeting Notes app (Settings → Obsidian).";

/** `fnk_<48 hex>.<K base64url>` → token (sent to the server) and K (kept on this device). */
export function parseConnectionKey(raw: string): ParsedKey {
	const s = (raw || "").trim();
	if (!s) return { ok: false, reason: "empty" };
	const dot = s.indexOf(".");
	const token = dot < 0 ? s : s.slice(0, dot);
	if (!/^fnk_[0-9a-f]{48}$/i.test(token)) return { ok: false, reason: "invalid" };
	if (dot < 0) return { ok: false, reason: "old" };
	const k = s.slice(dot + 1);
	if (!/^[A-Za-z0-9_-]{43}$/.test(k)) return { ok: false, reason: "invalid" };
	let K: Uint8Array;
	try {
		K = b64Decode(k);
	} catch {
		return { ok: false, reason: "invalid" };
	}
	if (K.length !== 32) return { ok: false, reason: "invalid" };
	return { ok: true, token, K };
}

// ------------------------------------------------------------ derivation

async function hmac(key: Uint8Array | CryptoKey, msg: Uint8Array): Promise<Uint8Array> {
	const k =
		key instanceof Uint8Array
			? await subtle().importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
			: key;
	return new Uint8Array(await subtle().sign("HMAC", k, msg));
}

/** Raw derived bytes (exported for the test vectors). */
export async function deriveRaw(K: Uint8Array): Promise<{ enc: Uint8Array; ref: Uint8Array; kid: string }> {
	const hk = await subtle().importKey("raw", K, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const enc = await hmac(hk, textEnc.encode("fleeting-notes enc v1"));
	const ref = await hmac(hk, textEnc.encode("fleeting-notes ref v1"));
	const kid = hex(await hmac(hk, textEnc.encode("fleeting-notes kid v1"))).slice(0, 16);
	return { enc, ref, kid };
}

export interface NoteKeys {
	kid: string;
	encKey: CryptoKey;
	refKey: CryptoKey;
}

export async function deriveKeys(K: Uint8Array): Promise<NoteKeys> {
	const raw = await deriveRaw(K);
	const encKey = await subtle().importKey("raw", raw.enc, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
	const refKey = await subtle().importKey("raw", raw.ref, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	raw.enc.fill(0);
	raw.ref.fill(0);
	return { kid: raw.kid, encKey, refKey };
}

/** `ref` = first 32 hex chars of HMAC(refKey, noteId). */
export async function noteRef(keys: NoteKeys, noteId: string): Promise<string> {
	return hex(await hmac(keys.refKey, textEnc.encode(noteId))).slice(0, 32);
}

// ------------------------------------------------------------ messages

/** Encrypt `{"v":1,"note":…}` → base64url(iv ‖ ct ‖ tag). `iv` only for tests. */
export async function seal(keys: NoteKeys, note: unknown, iv?: Uint8Array): Promise<string> {
	const c = webCrypto();
	if (!iv && !c) throw new Error("This device has no WebCrypto; end-to-end encryption is not available");
	const nonce = iv || (c as Crypto).getRandomValues(new Uint8Array(12));
	const pt = textEnc.encode(JSON.stringify({ v: 1, note }));
	const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: nonce }, keys.encKey, pt));
	const out = new Uint8Array(nonce.length + ct.length);
	out.set(nonce, 0);
	out.set(ct, nonce.length);
	return b64urlEncode(out);
}

/** Decrypt a message's `data`. Throws when it can't be decrypted (wrong key, damaged). */
export async function open(keys: NoteKeys, data: string): Promise<{ v: number; note: unknown }> {
	const b = b64Decode(data);
	if (b.length < 12 + 16) throw new Error("Message too short");
	const pt = await subtle().decrypt({ name: "AES-GCM", iv: b.subarray(0, 12) }, keys.encKey, b.subarray(12));
	const obj: unknown = JSON.parse(textDec.decode(pt));
	if (!obj || typeof obj !== "object") throw new Error("Not a message");
	return obj as { v: number; note: unknown };
}
