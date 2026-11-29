// Shared test helpers: bundle the plugin against the Obsidian mock, and a reference
// "app" side with Node crypto (same helpers as server/test/api.test.js).
import esbuild from "esbuild";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

export const here = path.dirname(fileURLToPath(import.meta.url));
const build = path.join(here, ".build");

export async function buildPlugin() {
	fs.mkdirSync(path.join(build, "node_modules/obsidian"), { recursive: true });
	fs.writeFileSync(
		path.join(build, "node_modules/obsidian/package.json"),
		JSON.stringify({ name: "obsidian", type: "module", main: "index.mjs" }),
	);
	fs.writeFileSync(path.join(build, "node_modules/obsidian/index.mjs"), 'export * from "../../../mock-obsidian.mjs";\n');
	for (const [entry, out] of [
		["../src/main.ts", "plugin.mjs"],
		["../src/crypto.ts", "crypto.mjs"],
	]) {
		await esbuild.build({
			entryPoints: [path.join(here, entry)],
			bundle: true,
			format: "esm",
			platform: "node",
			external: ["obsidian"],
			outfile: path.join(build, out),
			logLevel: "warning",
		});
	}
	const mock = await import(pathToFileURL(path.join(here, "mock-obsidian.mjs")).href);
	const pluginMod = await import(pathToFileURL(path.join(build, "plugin.mjs")).href);
	const cryptoMod = await import(pathToFileURL(path.join(build, "crypto.mjs")).href);
	return { mock, Plugin: pluginMod.default, testConnection: pluginMod.testConnection, cryptoMod };
}

// --- reference client crypto (docs/API.md "Encryption") ---
const hmac = (k, s) => crypto.createHmac("sha256", k).update(s).digest();
export function keys(K) {
	return {
		K,
		enc: hmac(K, "fleeting-notes enc v1"),
		refKey: hmac(K, "fleeting-notes ref v1"),
		kid: hmac(K, "fleeting-notes kid v1").toString("hex").slice(0, 16),
	};
}
export const ref = (k, id) => hmac(k.refKey, id).toString("hex").slice(0, 32);
export function seal(k, note, iv = crypto.randomBytes(12)) {
	const c = crypto.createCipheriv("aes-256-gcm", k.enc, iv);
	const ct = Buffer.concat([c.update(JSON.stringify({ v: 1, note })), c.final(), c.getAuthTag()]);
	return Buffer.concat([iv, ct]).toString("base64url");
}
export function open(k, data) {
	const b = Buffer.from(data, "base64url");
	const d = crypto.createDecipheriv("aes-256-gcm", k.enc, b.subarray(0, 12));
	d.setAuthTag(b.subarray(b.length - 16));
	return JSON.parse(Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString()).note;
}
export const msg = (k, note, to = "targets") => ({ to, ref: ref(k, note.id), kid: k.kid, data: seal(k, note) });

/** requestUrl() response shape from a status + JSON body. */
export function response(status, text) {
	return {
		status,
		get json() {
			return JSON.parse(text);
		},
		text,
		arrayBuffer: new TextEncoder().encode(text).buffer,
		headers: {},
	};
}

/** A requestUrl() implementation on top of fetch (for the interop test). */
export async function fetchRequest(req) {
	const r = await fetch(req.url, {
		method: req.method,
		headers: { ...(req.headers || {}), ...(req.contentType ? { "Content-Type": req.contentType } : {}) },
		body: req.body,
	});
	return response(r.status, await r.text());
}
