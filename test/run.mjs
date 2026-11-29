// End-to-end test of the sync logic: bundles src/main.ts against an in-memory Obsidian mock and
// a mock zero-knowledge relay that follows docs/API.md (v2). The "app" side encrypts and
// decrypts with Node crypto, like the PWA does with WebCrypto.
// Run: npm test
import assert from "assert/strict";
import crypto from "crypto";
import YAML from "yaml";
import { buildPlugin, keys, msg, open, response, ref, seal } from "./helpers.mjs";

const { mock, Plugin, testConnection } = await buildPlugin();
const { clock, notices, net, App } = mock;

globalThis.window = globalThis;
Date.now = () => clock.now;
const tick = (ms = 1000) => (clock.now += ms);
// No real timers in tests (startup/delete-triggered syncs are invoked explicitly).
globalThis.setTimeout = () => 0;
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};

// ------------------------------------------------------------ mock relay
const K = keys(crypto.randomBytes(32));
const Kbad = keys(crypto.randomBytes(32));
const TOKEN = "fnk_" + "a".repeat(48);
const CONNECTION_KEY = `${TOKEN}.${K.K.toString("base64url")}`;
const OB = "c:1";
const PHONE = "d:phone";

const relay = {
	kid: K.kid,
	endpoints: [
		{ id: PHONE, kind: "app", label: "Phone", lastSeenAt: null },
		{ id: OB, kind: "obsidian", label: "Vault", lastSeenAt: null },
	],
	msgs: new Map(), // id -> {id, from, fromKind, ref, kid, data, at, pending:Set}
	boxes: new Map(), // endpoint -> ids[]
	latest: new Map(),
	done: new Map(),
	log: [],
	fail: null, // { path, status } forces an error for matching requests
};
const kindOf = (id) => relay.endpoints.find((e) => e.id === id)?.kind;
function unqueue(m, ep) {
	relay.boxes.set(ep, (relay.boxes.get(ep) || []).filter((x) => x !== m.id));
	m.pending.delete(ep);
	if (!m.pending.size) {
		relay.msgs.delete(m.id);
		relay.done.set(m.id, m.from);
	}
}
function rsend(from, list) {
	return list.map((m) => {
		if (m.kid !== relay.kid) throw Object.assign(new Error("kid"), { status: 409 });
		const others = relay.endpoints.filter((p) => p.id !== from);
		const to =
			m.to === "all" ? others : m.to === "targets" ? others.filter((p) => p.kind !== "app") : others.filter((p) => m.to.includes(p.id));
		const id = crypto.randomUUID();
		if (!to.length) return { id, recipients: 0 };
		const old = relay.msgs.get(relay.latest.get(`${from}|${m.ref}`));
		if (old) for (const p of to) if (old.pending.has(p.id)) unqueue(old, p.id);
		relay.msgs.set(id, { id, from, fromKind: kindOf(from), ref: m.ref, kid: m.kid, data: m.data, at: clock.now, pending: new Set(to.map((p) => p.id)) });
		for (const p of to) relay.boxes.set(p.id, [...(relay.boxes.get(p.id) || []), id]);
		relay.latest.set(`${from}|${m.ref}`, id);
		return { id, recipients: to.length };
	});
}
const rinbox = (ep) => (relay.boxes.get(ep) || []).map((id) => relay.msgs.get(id)).filter(Boolean).map(({ pending, ...m }) => m);
const rack = (ep, ids) => ids.forEach((id) => relay.msgs.get(id)?.pending.has(ep) && unqueue(relay.msgs.get(id), ep));
const rstatus = (ep, ids) =>
	Object.fromEntries(ids.map((id) => [id, relay.msgs.get(id)?.from === ep ? "pending" : relay.done.get(id) === ep ? "done" : "unknown"]));
function restartRelay() {
	relay.msgs.clear();
	relay.boxes.clear();
	relay.latest.clear();
	relay.done.clear();
}

net.handler = async (req) => {
	const u = new URL(req.url);
	const body = req.body ? JSON.parse(req.body) : undefined;
	relay.log.push({ method: req.method, path: u.pathname, body, raw: req.body || "", auth: req.headers.Authorization });
	if (relay.fail && (!relay.fail.path || relay.fail.path === u.pathname)) return response(relay.fail.status, JSON.stringify({ error: "forced" }));
	if (req.headers.Authorization !== `Bearer ${TOKEN}`) return response(401, JSON.stringify({ error: "Connection key invalid" }));
	const ok = (o) => response(200, JSON.stringify(o));
	try {
		switch (u.pathname) {
			case "/api/relay/whoami":
				return ok({ self: OB, kind: "obsidian", label: "Vault", email: "me@example.com", kid: relay.kid });
			case "/api/relay/peers":
				return ok({ self: OB, peers: relay.endpoints.filter((e) => e.id !== OB) });
			case "/api/relay/send":
				return ok({ results: rsend(OB, body.messages) });
			case "/api/relay/inbox":
				return ok({ messages: rinbox(OB), more: false });
			case "/api/relay/ack":
				rack(OB, body.ids);
				return ok({ ok: true });
			case "/api/relay/status":
				return ok({ status: rstatus(OB, body.ids) });
		}
	} catch (e) {
		return response(e.status || 500, JSON.stringify({ error: e.message }));
	}
	return response(404, JSON.stringify({ error: "Not found" }));
};

// The app (PWA device) side.
const app_ = {
	send(note, to = note.mode === "push" ? "targets" : "all", k = K) {
		return rsend(PHONE, [{ ...msg(k, note, to) }])[0].id;
	},
	/** Decrypt and ack everything waiting for `ep`. */
	receive(ep = PHONE) {
		const ms = rinbox(ep);
		rack(ep, ms.map((m) => m.id));
		return ms.map((m) => ({ ...open(K, m.data), _from: m.from, _ref: m.ref }));
	},
	status: (ids) => rstatus(PHONE, ids),
};
function note(fields) {
	return { title: "", type: "text", body: "", pinned: false, mode: "sync", createdAt: clock.now, updatedAt: clock.now, deleted: false, ...fields };
}

// ------------------------------------------------------------ helpers
const app = new App();
const v = app.vault;
let plugin = new Plugin(app, { id: "fleeting-notes-sync" });
// Shipped data.json shape (see README).
plugin._data = { settings: { serverUrl: "https://www.fleeting-notes.com", connectionKey: "" } };
await plugin.onload();
assert.equal(plugin.settings.folder, "Notes/Fleeting notes");
assert.equal(plugin.settings.intervalSeconds, 30);
plugin.settings.connectionKey = CONNECTION_KEY;

const read = (p) => v.data.get(p);
const fm = (p) => YAML.parse(/^---\n([\s\S]*?)\n---/.exec(read(p))[1]);
const files = (dir) => [...v.files.keys()].filter((k) => k.startsWith(dir + "/")).sort();
const sentByOb = () => relay.log.filter((l) => l.path === "/api/relay/send").flatMap((l) => l.body.messages);
const F = "Notes/Fleeting notes";
let passed = 0;
async function step(name, fn) {
	notices.length = 0;
	relay.log.length = 0;
	tick();
	await fn();
	passed++;
	console.log("ok -", name);
}
const sync = async (manual = true) => {
	tick();
	await plugin.sync(manual);
};
const waitFor = async (cond) => {
	for (let i = 0; i < 100_000 && !cond(); i++) await new Promise((r) => setImmediate(r));
	assert.ok(cond(), "timed out");
};

// ------------------------------------------------------------ scenarios
const ID = {
	push: "11111111-1111-4111-8111-111111111111",
	sync: "22222222-2222-4222-8222-222222222222",
	voice: "33333333-3333-4333-8333-333333333333",
	twin: "44444444-4444-4444-8444-444444444444",
	gone: "55555555-5555-4555-8555-555555555555",
};
const AUDIO = Buffer.from([1, 2, 3, 250, 251]);
const sent = {};

await step("first sync: push, sync, voice (inline audio) notes created; all acked; no echo; only ciphertext on the wire", async () => {
	sent.push = app_.send(note({ id: ID.push, title: "Idea: caching?", body: "cache all the things", mode: "push" }));
	sent.sync = app_.send(note({ id: ID.sync, title: "Shopping", type: "bullet", body: "- milk\n- eggs" }));
	sent.voice = app_.send(
		note({ id: ID.voice, title: "Voice memo", type: "voice", body: "remark", audioMime: "audio/mp4", audioDuration: 3, audio: AUDIO.toString("base64") }),
	);
	sent.twin = app_.send(note({ id: ID.twin, title: "Shopping", body: "other list" }));
	sent.gone = app_.send(note({ id: ID.gone, title: "Old", body: "x", deleted: true }));
	await sync();
	assert.deepEqual(files(F), [`${F}/Idea caching.md`, `${F}/Shopping 2.md`, `${F}/Shopping.md`, `${F}/Voice memo.md`]);
	const f = fm(`${F}/Idea caching.md`);
	assert.equal(f.fn_id, ID.push);
	assert.equal(f.fn_mode, "push");
	assert.equal(f.notetype, "fleeting");
	assert.equal(f.doctype, "note");
	assert.equal(f.obsidianUIMode, "preview");
	assert.match(String(f.day), /^\d{4}-\d{2}-\d{2}$/);
	assert.deepEqual(f.tags, ["fleeting"]);
	assert.equal(typeof f.fn_updated, "number");
	assert.equal(f.fn_pinned, false);
	const audio = files("System/Attachments/Fleeting");
	assert.equal(audio.length, 1);
	assert.match(audio[0], /\.m4a$/);
	assert.deepEqual(Buffer.from(v.data.get(audio[0])), AUDIO);
	assert.ok(read(`${F}/Voice memo.md`).includes(`![[${audio[0].split("/").pop()}]]\n\nremark`));
	const ack = relay.log.find((l) => l.path === "/api/relay/ack");
	assert.equal(ack.body.ids.length, 5);
	assert.deepEqual(Object.values(app_.status(Object.values(sent))), ["done", "done", "done", "done", "done"]);
	assert.equal(sentByOb().length, 0, "nothing echoed back to the sender");
	assert.deepEqual(notices, ["Fleeting Notes: 4 new"]);
	// Ack came after the vault write and the state save.
	const order = relay.log.map((l) => l.path);
	assert.ok(order.indexOf("/api/relay/inbox") < order.indexOf("/api/relay/ack"));
	assert.ok(plugin._data.notes[ID.sync], "state persisted before ack");
	// The server only ever saw the token (never K) and ciphertext.
	for (const l of relay.log) {
		assert.equal(l.auth, `Bearer ${TOKEN}`);
		assert.ok(!l.raw.includes(K.K.toString("base64url")));
	}
});

await step("same push note delivered again (resend) is not duplicated; a deleted push note isn't recreated", async () => {
	app_.send(note({ id: ID.push, title: "Idea: caching?", body: "cache all the things", mode: "push" }));
	await sync();
	assert.equal(files(F).length, 4);
	assert.equal(rinbox(OB).length, 0, "acked");
	assert.deepEqual(notices, ["Fleeting Notes: up to date"]);
});

await step("app edit of sync note: title rename + body overwrite", async () => {
	app_.send(note({ id: ID.sync, title: "Groceries", type: "bullet", body: "- milk\n- bread", createdAt: clock.now - 5000 }));
	const updatedAt = clock.now;
	await sync();
	assert.equal(v.getAbstractFileByPath(`${F}/Shopping.md`), null);
	assert.ok(read(`${F}/Groceries.md`).endsWith("- milk\n- bread\n"));
	assert.equal(fm(`${F}/Groceries.md`).fn_updated, updatedAt);
	assert.deepEqual(notices, ["Fleeting Notes: 1 updated"]);
	assert.equal(sentByOb().length, 0);
});

await step("local edit of sync note is sent to all (body only, no template text), tracked until done", async () => {
	tick();
	const p = `${F}/Groceries.md`;
	await v.userWrite(p, read(p).replace("- bread", "- bread\n- butter") + "\nextra line\n");
	const editedAt = v.getAbstractFileByPath(p).stat.mtime;
	await sync();
	const out = sentByOb();
	assert.equal(out.length, 1);
	assert.equal(out[0].to, "all");
	assert.equal(out[0].kid, K.kid);
	assert.equal(out[0].ref, ref(K, ID.sync));
	assert.ok(!JSON.stringify(out[0]).includes("butter"), "plaintext never on the wire");
	const got = app_.receive();
	assert.equal(got.length, 1);
	assert.equal(got[0].id, ID.sync);
	assert.equal(got[0].body, "- milk\n- bread\n- butter\n\nextra line");
	assert.equal(got[0].title, "Groceries");
	assert.equal(got[0].type, "bullet");
	assert.equal(got[0].mode, "sync");
	assert.equal(got[0].deleted, false);
	assert.equal(got[0].updatedAt, editedAt, "updatedAt = file mtime");
	assert.equal(fm(p).fn_updated, editedAt);
	assert.deepEqual(notices, ["Fleeting Notes: 1 sent"]);
	assert.equal(plugin._data.outbox.length, 1);
	assert.ok(plugin._data.outbox[0].msgId);
	// Next run: status done → no longer tracked; our own rewrite must not look like an edit.
	await sync();
	assert.equal(sentByOb().length, 1);
	assert.equal(plugin._data.outbox.length, 0);
	assert.ok(relay.log.some((l) => l.path === "/api/relay/status"));
});

await step("voice note local edit: audio embed kept out of the body, audio sent inline", async () => {
	tick();
	const p = `${F}/Voice memo.md`;
	await v.userWrite(p, read(p).replace("remark", "remark, transcribed"));
	await sync();
	const [got] = app_.receive();
	assert.equal(got.body, "remark, transcribed");
	assert.equal(got.type, "voice");
	assert.equal(got.audioMime, "audio/mp4");
	assert.equal(got.audioDuration, 3);
	assert.equal(got.audio, AUDIO.toString("base64"));
	assert.ok(read(p).includes("![["));
});

await step("local rename → title change sent", async () => {
	tick();
	await app.fileManager.renameFile(v.getAbstractFileByPath(`${F}/Shopping 2.md`), `${F}/Errands.md`);
	await sync();
	const [got] = app_.receive();
	assert.equal(got.id, ID.twin);
	assert.equal(got.title, "Errands");
	assert.ok(v.getAbstractFileByPath(`${F}/Errands.md`));
});

await step("conflict: app version newer than local edit → app wins, local edit not sent", async () => {
	const p = `${F}/Errands.md`;
	tick();
	await v.userWrite(p, read(p).replace("other list", "local edit"));
	tick();
	app_.send(note({ id: ID.twin, title: "Errands", body: "server edit" }));
	await sync();
	assert.ok(read(p).includes("server edit"));
	assert.ok(!read(p).includes("local edit"));
	assert.equal(app_.receive().length, 0, "nothing sent back");
});

await step("older copy from the app → ignored, our newer version is sent to that device", async () => {
	app_.send(note({ id: ID.twin, title: "Errands", body: "stale", updatedAt: clock.now - 60_000 }));
	await sync();
	assert.ok(read(`${F}/Errands.md`).includes("server edit"));
	const out = sentByOb();
	assert.equal(out.length, 1);
	assert.deepEqual(out[0].to, [PHONE]);
	assert.equal(app_.receive()[0].body, "server edit");
});

await step("sync tombstone → file (and audio) moved to trash, no echo", async () => {
	app_.send(note({ id: ID.voice, title: "Voice memo", type: "voice", deleted: true }));
	await sync();
	assert.equal(v.getAbstractFileByPath(`${F}/Voice memo.md`), null);
	assert.ok(v.trashed.includes(`${F}/Voice memo.md`));
	assert.equal(files("System/Attachments/Fleeting").length, 0);
	assert.equal(sentByOb().length, 0);
	assert.deepEqual(notices, ["Fleeting Notes: 1 removed"]);
	assert.ok(plugin._data.tombstones[ID.voice]);
});

await step("local delete of sync note → tombstone to all; an older copy can't bring it back", async () => {
	const createdAt = clock.now;
	await v.trash(v.getAbstractFileByPath(`${F}/Errands.md`), true);
	await sync(false);
	const [got] = app_.receive();
	assert.equal(got.id, ID.twin);
	assert.equal(got.deleted, true);
	assert.ok(got.updatedAt >= createdAt);
	// Phone hadn't seen the delete yet and sends an older edit.
	app_.send(note({ id: ID.twin, title: "Errands", body: "zombie", updatedAt: createdAt - 10 }));
	await sync(false);
	assert.equal(v.getAbstractFileByPath(`${F}/Errands.md`), null);
	assert.ok(!files(F).some((x) => read(x).includes("zombie")));
	const [back] = app_.receive();
	assert.equal(back.deleted, true, "tombstone re-sent to the device with the stale copy");
});

await step("local delete of push note does nothing on the server; resend doesn't recreate it", async () => {
	await v.trash(v.getAbstractFileByPath(`${F}/Idea caching.md`), true);
	await sync(false);
	assert.equal(sentByOb().length, 0);
	app_.send(note({ id: ID.push, title: "Idea: caching?", body: "cache all the things", mode: "push" }));
	await sync(false);
	assert.equal(v.getAbstractFileByPath(`${F}/Idea caching.md`), null);
	assert.equal(rinbox(OB).length, 0);
});

await step("send current note creates a sync note and sends it", async () => {
	await v.createFolder("Ideas");
	const f = await v.create("Ideas/My thought.md", "---\nfoo: bar\n---\nSome thinking\n");
	app.activeFile = f;
	const cmd = plugin.commands.find((c) => c.id === "send-current-note");
	assert.ok(cmd.checkCallback(true));
	cmd.checkCallback(false);
	await waitFor(() => rinbox(PHONE).length > 0);
	await waitFor(() => !plugin.syncing);
	const [got] = app_.receive();
	assert.equal(got.mode, "sync");
	assert.equal(got.title, "My thought");
	assert.equal(got.body, "Some thinking");
	const meta = fm("Ideas/My thought.md");
	assert.equal(meta.foo, "bar");
	assert.equal(meta.fn_id, got.id);
	assert.match(meta.fn_id, /^[0-9a-f-]{36}$/);
	assert.ok(read("Ideas/My thought.md").includes("Some thinking"));
	assert.ok(v.getAbstractFileByPath("Ideas/My thought.md"), "not moved");
	// An app edit comes back into the same file.
	tick();
	app_.send({ ...got, body: "Edited in PWA", updatedAt: clock.now });
	await sync();
	assert.ok(read("Ideas/My thought.md").includes("Edited in PWA"));
	ID.mine = got.id;
});

await step("a new device is seeded with every live sync note (not push notes, not tombstones)", async () => {
	relay.endpoints.push({ id: "d:tablet", kind: "app", label: "Tablet", lastSeenAt: null });
	await sync(false);
	const got = app_.receive("d:tablet");
	assert.deepEqual(got.map((n) => n.id).sort(), [ID.sync, ID.mine].sort());
	assert.ok(got.every((n) => n.mode === "sync" && !n.deleted));
	assert.equal(app_.receive().length, 0, "the phone isn't seeded again");
	assert.deepEqual(plugin._data.peers.sort(), ["d:phone", "d:tablet"]);
	await sync(false);
	assert.equal(app_.receive("d:tablet").length, 0, "seeded once");
	assert.equal(plugin._data.outbox.length, 0);
});

await step("relay restart: status unknown → sent again", async () => {
	tick();
	const p = `${F}/Groceries.md`;
	await v.userWrite(p, read(p).replace("extra line", "after restart"));
	await sync(false);
	assert.equal(plugin._data.outbox.length, 1);
	restartRelay();
	await sync(false);
	const got = app_.receive();
	assert.equal(got.length, 1);
	assert.ok(got[0].body.includes("after restart"));
	await sync(false);
	assert.equal(plugin._data.outbox.length, 1, "pending until the tablet has it too");
	assert.equal(app_.receive("d:tablet").length, 1);
	await sync(false);
	assert.equal(plugin._data.outbox.length, 0);
});

await step("wrong kid / undecryptable message: not acked, one notice", async () => {
	// A message with another kid (sent while the account had another key)...
	relay.kid = Kbad.kid;
	app_.send(note({ id: crypto.randomUUID(), title: "Other key" }), "all", Kbad);
	relay.kid = K.kid;
	// ...and one with the right kid that doesn't decrypt.
	rsend(PHONE, [{ to: "all", ref: ref(K, "x"), kid: K.kid, data: seal(Kbad, note({ id: "x" })) }]);
	await sync(false);
	const n1 = notices.filter((n) => n.includes("encryption key is out of date"));
	assert.equal(n1.length, 1);
	assert.equal(rinbox(OB).length, 2, "none of them acked");
	assert.equal(plugin.statusBar.text, "Fleeting: key out of date");
	await sync(false);
	assert.equal(notices.filter((n) => n.includes("encryption key is out of date")).length, 1, "not repeated");
	assert.equal(rinbox(OB).length, 2);
	rack(OB, rinbox(OB).map((m) => m.id)); // clean up
});

await step("401 / 402 / 507 / offline handling; nothing dropped, persisted across a restart", async () => {
	tick();
	const p = `${F}/Groceries.md`;
	await v.userWrite(p, read(p).replace("after restart", "while failing"));
	relay.fail = { status: 401 };
	await sync(false);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /^Fleeting Notes: Connection key invalid/);
	assert.equal(plugin.statusBar.text, "Fleeting: key invalid");
	await sync(false); // same error on auto-sync: no repeated notice
	assert.equal(notices.length, 1);
	relay.fail = { path: "/api/relay/send", status: 402 };
	await sync(true);
	assert.match(notices[1], /^Fleeting Notes: Subscription needed/);
	assert.equal(plugin.statusBar.text, "Fleeting: subscription needed");
	relay.fail = { path: "/api/relay/send", status: 507 };
	await sync(false);
	assert.match(notices[2], /can't take more notes right now/);
	assert.equal(plugin.statusBar.text, "Fleeting: server busy");
	relay.fail = null;
	const h = net.handler;
	net.handler = null;
	await sync(false);
	assert.equal(notices.length, 3, "offline auto-sync is silent");
	assert.equal(plugin.statusBar.text, "Fleeting: offline");
	net.handler = h;
	assert.equal(plugin._data.outbox.filter((i) => !i.msgId).length, 1, "edit still queued");
	assert.equal(app_.receive().length, 0);

	// Restart Obsidian: the queued edit survives in data.json and goes out.
	v.handlers = {};
	const data = plugin._data;
	plugin = new Plugin(app, { id: "fleeting-notes-sync" });
	plugin._data = data;
	await plugin.onload();
	await sync(false);
	const got = app_.receive();
	assert.equal(got.length, 1);
	assert.ok(got[0].body.includes("while failing"));
	assert.match(plugin.statusBar.text, /^Fleeting: \d\d:\d\d$/);
});

await step("old key (no .K) → clear notice, nothing sent; key mismatch → notice; Test connection", async () => {
	plugin.settings.connectionKey = TOKEN;
	await sync(true);
	assert.deepEqual(notices, [
		"Fleeting Notes: This is an old connection key. Make a new one in the Fleeting Notes app (Settings → Obsidian).",
	]);
	assert.equal(relay.log.length, 0);
	assert.equal(plugin.statusBar.text, "Fleeting: old key");
	const desc = (e) => String(e);
	assert.match((await testConnection("https://x", TOKEN, desc)).message, /old connection key/);

	plugin.settings.connectionKey = `${TOKEN}.${Kbad.K.toString("base64url")}`;
	await sync(true);
	assert.match(notices[1], /This key doesn't match your account's encryption key/);
	assert.equal(plugin.statusBar.text, "Fleeting: key mismatch");
	assert.ok(relay.log.every((l) => l.path === "/api/relay/whoami"), "stopped after whoami");
	let r = await testConnection("https://www.fleeting-notes.com", plugin.settings.connectionKey, desc);
	assert.equal(r.ok, false);
	assert.match(r.message, /doesn't match your account's encryption key/);

	plugin.settings.connectionKey = CONNECTION_KEY;
	r = await testConnection("https://www.fleeting-notes.com", CONNECTION_KEY, desc);
	assert.equal(r.ok, true);
	assert.match(r.message, /Connected as me@example\.com \(obsidian, “Vault”\)/);
	await sync(false);
	assert.match(plugin.statusBar.text, /^Fleeting: \d\d:\d\d$/);
});

await step("date+title filenames and extra tags", async () => {
	plugin.settings.filenameFormat = "date-title";
	plugin.settings.extraTags = "inbox, #capture";
	const id = "66666666-6666-4666-8666-666666666666";
	app_.send(note({ id, title: "Dated", body: "b", mode: "push" }));
	await sync();
	const p = files(F).find((x) => x.endsWith(" Dated.md"));
	assert.match(p, /\/\d{4}-\d{2}-\d{2} Dated\.md$/);
	assert.deepEqual(fm(p).tags, ["fleeting", "inbox", "capture"]);
});

await step("tombstones and received push ids expire after ~90 days", async () => {
	assert.ok(Object.keys(plugin._data.tombstones).length > 0);
	tick(91 * 86_400_000);
	await sync(false);
	assert.deepEqual(plugin._data.tombstones, {});
	assert.deepEqual(plugin._data.received, {});
});

console.log(`\n${passed} scenarios passed`);
if (process.env.SHOW) for (const p of [`${F}/Groceries.md`, "Ideas/My thought.md"]) console.log(`\n=== ${p}\n${read(p)}`);
