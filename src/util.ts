import { webCrypto } from "./crypto";

/** Characters Obsidian does not allow (or that break links) in file names; control characters too. */
const ILLEGAL = new Set('\\/:*?"<>|#^[]');

function replaceIllegal(s: string): string {
	let out = "";
	for (const ch of s) out += ch.charCodeAt(0) < 0x20 || ILLEGAL.has(ch) ? " " : ch;
	return out;
}

export function safeFileName(title: string, fallback: string): string {
	let s = replaceIllegal(title || "").replace(/\s+/g, " ").trim();
	// No leading dots (hidden files) and no trailing dots/spaces (Windows).
	s = s.replace(/^\.+/, "").replace(/[. ]+$/, "");
	if (s.length > 100) s = s.slice(0, 100).trim();
	return s || fallback;
}

export function pad(n: number): string {
	return n < 10 ? "0" + n : String(n);
}

/** Local date as YYYY-MM-DD. */
export function ymd(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function hm(ms: number): string {
	const d = new Date(ms);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const DATE_PREFIX = /^\d{4}-\d{2}-\d{2} /;

export function audioExtension(mime: string | undefined): string {
	const m = (mime || "").toLowerCase().split(";")[0].trim();
	switch (m) {
		case "audio/webm":
		case "video/webm":
			return "webm";
		case "audio/ogg":
		case "audio/opus":
			return "ogg";
		case "audio/mp4":
		case "audio/x-m4a":
		case "audio/m4a":
		case "audio/aac":
		case "video/mp4":
			// Obsidian treats .mp4 as video; .m4a embeds as an audio player.
			return "m4a";
		case "audio/mpeg":
		case "audio/mp3":
			return "mp3";
		case "audio/wav":
		case "audio/x-wav":
		case "audio/wave":
			return "wav";
		case "audio/flac":
			return "flac";
		default:
			return "webm";
	}
}

export function imageExtension(mime: string | undefined): string {
	const m = (mime || "").toLowerCase().split(";")[0].trim();
	switch (m) {
		case "image/png":
			return "png";
		case "image/webp":
			return "webp";
		case "image/heic":
		case "image/heif":
			return "heic";
		case "image/jpeg":
		case "image/jpg":
		case "image/pjpeg":
		default:
			return "jpg";
	}
}

export interface SplitDoc {
	frontmatter: string | null; // raw YAML between the fences, or null
	body: string;
}

export function splitFrontmatter(content: string): SplitDoc {
	const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
	if (!m) return { frontmatter: null, body: content };
	return { frontmatter: m[1], body: content.slice(m[0].length) };
}

/** Normalise a body for comparison: unify newlines, trim surrounding blank space. */
export function normBody(s: string): string {
	return (s || "").replace(/\r\n/g, "\n").replace(/^\s*\n/, "").replace(/\s+$/, "");
}

/** Small non-cryptographic hash (FNV-1a, 32 bit) – only used to detect local edits. */
export function hash(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16);
}

export function uuid(): string {
	const c = webCrypto();
	if (c && typeof c.randomUUID === "function") return c.randomUUID();
	const b = new Uint8Array(16);
	if (c && typeof c.getRandomValues === "function") c.getRandomValues(b);
	else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
	b[6] = (b[6] & 0x0f) | 0x40;
	b[8] = (b[8] & 0x3f) | 0x80;
	const h = Array.from(b, (x) => (x < 16 ? "0" : "") + x.toString(16)).join("");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function joinPath(folder: string, name: string): string {
	const f = (folder || "").replace(/^\/+|\/+$/g, "");
	return f ? `${f}/${name}` : name;
}

export function dirname(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}
