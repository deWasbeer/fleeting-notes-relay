// INTEROP: the plugin against the real server (server/src/index.js, local mode), with this test
// acting as the PWA ("app") using Node crypto like server/test/api.test.js.
import assert from "assert/strict";
import { spawn } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { buildPlugin, fetchRequest, here, keys, msg, open } from "./helpers.mjs";

const SERVER = path.resolve(here, "../../server/src/index.js");
if (!fs.existsSync(SERVER)) {
	console.log(`skip - interop: ${SERVER} not found`);
	process.exit(0);
}

const { mock, Plugin, testConnection } = await buildPlugin();
const { clock, notices, net, App } = mock;
Object.defineProperty(clock, "now", { get: () => Date.now(), set() {} }); // real time for file mtimes
// The plugin's own timers are not needed (syncs are triggered explicitly).
globalThis.window = { setTimeout: () => 0, setInterval: () => 0, clearInterval() {} };
// The plugin always talks to www.fleeting-notes.com: send those requests to the local server.
net.handler = (req) => fetchRequest({ ...req, url: req.url.replace("https://www.fleeting-notes.com", BASE) });

const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fn-obsidian-interop-"));
const proc = spawn(process.execPath, [SERVER], {
	cwd: path.dirname(path.dirname(SERVER)),
	env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, LOCAL_MODE: "true", SMTP_HOST: "", PUBLIC_URL: BASE },
});
let out = "";
proc.stdout.on("data", (d) => (out += d));
proc.stderr.on("data", (d) => (out += d));
const cleanup = () => {
	proc.kill();
	fs.rmSync(dataDir, { recursive: true, force: true });
};
process.on("exit", cleanup);
for (let i = 0; !out.includes("API on"); i++) {
	if (i > 200 || proc.exitCode !== null) throw new Error("server did not start:\n" + out);
	await new Promise((r) => setTimeout(r, 50));
}

const api = async (method, p, body, headers = {}) => {
	const r = await fetch(BASE + p, { method, headers: { "Content-Type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
	const data = await r.json().catch(() => null);
	assert.ok(r.status < 400, `${method} ${p} → ${r.status} ${JSON.stringify(data)}`);
	return data;
};

let passed = 0;
async function step(name, fn) {
	notices.length = 0;
	await fn();
	passed++;
	console.log("ok -", name);
}
const pause = () => new Promise((r) => setTimeout(r, 15)); // distinct ms timestamps

// --- account: key, an app device, an Obsidian connector ---
const K = keys(crypto.randomBytes(32));
await api("PUT", "/api/me/key", { kid: K.kid });
const phone = (await api("POST", "/api/devices", { label: "Phone" })).id;
const appCall = (m, p, b) => api(m, p, b, { "X-Device": phone });
const { key: token } = await api("POST", "/api/connectors", { target: "obsidian", label: "Vault" });
assert.match(token, /^fnk_[0-9a-f]{48}$/);
const connectionKey = `${token}.${K.K.toString("base64url")}`;

const appSend = async (note, to) => (await appCall("POST", "/api/relay/send", { messages: [msg(K, note, to)] })).results[0];
const appStatus = async (ids) => (await appCall("POST", "/api/relay/status", { ids })).status;
const appReceive = async (call = appCall) => {
	const { messages } = await call("GET", "/api/relay/inbox");
	await call("POST", "/api/relay/ack", { ids: messages.map((m) => m.id) });
	return messages.map((m) => ({ ...open(K, m.data), _from: m.from, _fromKind: m.fromKind }));
};
const note = (over) => {
	const ts = Date.now();
	return { id: crypto.randomUUID(), title: "", type: "text", body: "", pinned: false, mode: "sync", createdAt: ts, updatedAt: ts, deleted: false, ...over };
};

const app = new App();
const v = app.vault;
const plugin = new Plugin(app, { id: "fleeting-notes-relay" });
plugin._data = { settings: { connectionKey } };
app.fileManager.attachmentFolderPath = "Attachments";
await plugin.onload();
const F = "Fleeting notes";
const ATT = "Attachments"; // Obsidian's attachment folder (Settings → Files and links)
const files = (dir) => [...v.files.keys()].filter((k) => k.startsWith(dir + "/")).sort();
const read = (p) => v.data.get(p);

const AUDIO = crypto.randomBytes(4096);
const push = note({ title: "Buy milk", body: "secret push body", mode: "push" });
const shared = note({ title: "Shared list", type: "bullet", body: "- one\n- two" });
const voice = note({ title: "Voice memo", type: "voice", body: "transcript", audioMime: "audio/webm", audioDuration: 2, audio: AUDIO.toString("base64") });
const sentIds = {};

await step("Test connection: whoami kid matches; another K is refused", async () => {
	const r = await testConnection(BASE, connectionKey, String);
	assert.equal(r.ok, true, r.message);
	assert.match(r.message, /local@localhost \(obsidian, “Vault”\)/);
	const wrong = await testConnection(BASE, `${token}.${crypto.randomBytes(32).toString("base64url")}`, String);
	assert.equal(wrong.ok, false);
	assert.match(wrong.message, /doesn't match your account's encryption key/);
	assert.match((await testConnection(BASE, token, String)).message, /old connection key/);
});

await step("plugin receives push, sync and voice notes (audio inline) and acks → app status done", async () => {
	sentIds.push = (await appSend(push, "targets")).id;
	sentIds.shared = (await appSend(shared, "all")).id;
	sentIds.voice = (await appSend(voice, "all")).id;
	await plugin.sync(true);
	assert.deepEqual(notices, ["Fleeting Notes: 3 new"]);
	assert.deepEqual(files(F), [`${F}/Buy milk.md`, `${F}/Shared list.md`, `${F}/Voice memo.md`]);
	assert.ok(read(`${F}/Buy milk.md`).includes("secret push body"));
	assert.ok(read(`${F}/Shared list.md`).includes("- one\n- two"));
	const audio = files(ATT);
	assert.equal(audio.length, 1);
	assert.match(audio[0], /\.webm$/);
	assert.deepEqual(Buffer.from(v.data.get(audio[0])), AUDIO);
	assert.ok(read(`${F}/Voice memo.md`).includes(`![[${audio[0].split("/").pop()}]]`));
	const st = await appStatus(Object.values(sentIds));
	assert.deepEqual(Object.values(st), ["done", "done", "done"]);
	assert.equal((await appReceive()).length, 0, "no echo to the phone");
});

await step("local edit → sent to all; the app decrypts it; tracking ends once the app acked", async () => {
	await pause();
	const p = `${F}/Shared list.md`;
	await v.userWrite(p, read(p).replace("- two", "- two\n- three (from Obsidian)"));
	await plugin.sync(false);
	assert.deepEqual(notices, ["Fleeting Notes: 1 sent"]);
	assert.equal(plugin._data.outbox.length, 1);
	const got = await appReceive();
	assert.equal(got.length, 1);
	assert.equal(got[0].id, shared.id);
	assert.equal(got[0].body, "- one\n- two\n- three (from Obsidian)");
	assert.equal(got[0].title, "Shared list");
	assert.equal(got[0].mode, "sync");
	assert.equal(got[0]._fromKind, "obsidian");
	assert.ok(got[0].updatedAt > shared.updatedAt);
	await plugin.sync(false);
	assert.equal(plugin._data.outbox.length, 0, "status done → no longer tracked");
});

await step("app edit wins over an older local state; voice edit carries the audio back", async () => {
	await pause();
	await appSend({ ...shared, body: "- edited in app", updatedAt: Date.now() }, "all");
	await plugin.sync(false);
	assert.ok(read(`${F}/Shared list.md`).includes("- edited in app"));
	await pause();
	const p = `${F}/Voice memo.md`;
	await v.userWrite(p, read(p).replace("transcript", "transcript, fixed"));
	await plugin.sync(false);
	const [got] = await appReceive();
	assert.equal(got.body, "transcript, fixed");
	assert.equal(Buffer.from(got.audio, "base64").compare(AUDIO), 0);
	assert.equal(got.audioMime, "audio/webm");
});

await step("a newly added device is seeded with the live sync notes", async () => {
	const tablet = (await api("POST", "/api/devices", { label: "Tablet" })).id;
	await plugin.sync(false);
	const got = await appReceive((m, p, b) => api(m, p, b, { "X-Device": tablet }));
	assert.deepEqual(got.map((n) => n.id).sort(), [shared.id, voice.id].sort());
	assert.ok(got.every((n) => n.mode === "sync"));
	assert.equal((await appReceive()).length, 0, "the phone isn't seeded again");
});

await step("app tombstone → file moved to trash; local delete → tombstone the app can read", async () => {
	await pause();
	await appSend({ ...voice, audio: undefined, deleted: true, updatedAt: Date.now() }, "all");
	await plugin.sync(false);
	assert.equal(v.getAbstractFileByPath(`${F}/Voice memo.md`), null);
	assert.equal(files(ATT).length, 0);
	await v.trash(v.getAbstractFileByPath(`${F}/Shared list.md`), true);
	await plugin.sync(false);
	const [got] = await appReceive();
	assert.equal(got.id, shared.id);
	assert.equal(got.deleted, true);
});

await step("the server's data directory holds no note text", async () => {
	const bytes = fs.readdirSync(dataDir).map((f) => fs.readFileSync(path.join(dataDir, f)));
	for (const word of ["secret push body", "Shared list", "from Obsidian", "transcript"]) {
		assert.ok(!bytes.some((b) => b.includes(word)), word);
	}
});

cleanup();
console.log(`\n${passed} interop scenarios passed (real server, local mode)`);
process.exit(0);
