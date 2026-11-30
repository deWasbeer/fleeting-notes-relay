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
let plugin = new Plugin(app, { id: "fleeting-notes-relay" });
// Shipped data.json shape (see README).
plugin._data = { settings: { serverUrl: "https://www.fleeting-notes.com", connectionKey: "" } };
app.fileManager.attachmentFolderPath = "Attachments";
await plugin.onload();
assert.equal(plugin.settings.folder, "Fleeting notes");
assert.equal(plugin.settings.attachmentsFolder, "", "default: Obsidian's attachment location");
assert.equal(plugin.settings.intervalSeconds, 30);
plugin.settings.connectionKey = CONNECTION_KEY;

const read = (p) => v.data.get(p);
const fm = (p) => YAML.parse(/^---\n([\s\S]*?)\n---/.exec(read(p))[1]);
const files = (dir) => [...v.files.keys()].filter((k) => k.startsWith(dir + "/")).sort();
const sentByOb = () => relay.log.filter((l) => l.path === "/api/relay/send").flatMap((l) => l.body.messages);
const F = "Fleeting notes";
const ATT = "Attachments"; // Obsidian's attachment folder (Settings → Files and links)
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
	// Neutral default template: only the plugin's keys + tags.
	assert.deepEqual(Object.keys(f).sort(), ["created", "fn_id", "fn_mode", "fn_pinned", "fn_type", "fn_updated", "tags", "updated"]);
	assert.deepEqual(f.tags, ["fleeting"]);
	assert.equal(typeof f.fn_updated, "number");
	assert.equal(f.fn_pinned, false);
	const audio = files(ATT);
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

await step("app edit keeps the user's own frontmatter and leaves its text alone; only plugin keys change", async () => {
	const p = `${F}/Groceries.md`;
	const split = /^---\n([\s\S]*?)\n---\n/.exec(read(p));
	// The user adds a key, a comment-free extra tag and a custom created date.
	const mine = YAML.parse(split[1]);
	mine.project = "home";
	mine.tags = ["fleeting", "errands"];
	mine.created = "2020-01-01";
	await v.userWrite(p, `---\n${YAML.stringify(mine)}---\n${read(p).slice(split[0].length)}`);
	const writes = [];
	const modify = v.modify.bind(v);
	v.modify = async (f, c) => (writes.push(f.path), modify(f, c));
	tick();
	app_.send(note({ id: ID.sync, title: "Groceries", type: "bullet", body: "- milk\n- bread\n- jam" }));
	const updatedAt = clock.now;
	await sync();
	v.modify = modify;
	const meta = fm(p);
	assert.equal(meta.project, "home");
	assert.equal(meta.created, "2020-01-01");
	assert.deepEqual(meta.tags, ["fleeting", "errands"]);
	assert.equal(meta.fn_updated, updatedAt);
	assert.equal(meta.updated, new Date(updatedAt).toISOString());
	assert.ok(read(p).endsWith("---\n- milk\n- bread\n- jam\n"));
	assert.ok(writes.length >= 1 && writes.every((x) => x === p));
	assert.deepEqual(notices, ["Fleeting Notes: 1 updated"]);
	// Put the body back as the next scenario expects it.
	tick();
	app_.send(note({ id: ID.sync, title: "Groceries", type: "bullet", body: "- milk\n- bread" }));
	await sync();
	assert.ok(read(p).endsWith("- milk\n- bread\n"));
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
	assert.ok(app.fileManager.trashed.includes(`${F}/Voice memo.md`), "via fileManager.trashFile");
	assert.equal(files(ATT).length, 0);
	assert.equal(sentByOb().length, 0);
	assert.deepEqual(notices, ["Fleeting Notes: 1 removed"]);
	assert.ok(plugin._data.tombstones[ID.voice]);
});

const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7]);
ID.photo = "77777777-7777-4777-8777-777777777777";
ID.photo2 = "88888888-8888-4888-8888-888888888888";

await step("photo note (inline image) → attachment file, embed at the top, remarks below", async () => {
	app_.send(note({ id: ID.photo, title: "Whiteboard", type: "photo", body: "from the meeting", imageMime: "image/jpeg", image: PHOTO.toString("base64") }));
	await sync();
	const att = files(ATT);
	assert.equal(att.length, 1);
	assert.match(att[0], /\/fleeting-\d{4}-\d{2}-\d{2}-77777777\.jpg$/);
	assert.deepEqual(Buffer.from(v.data.get(att[0])), PHOTO);
	const name = att[0].split("/").pop();
	assert.ok(read(`${F}/Whiteboard.md`).includes(`---\n![[${name}]]\n\nfrom the meeting\n`));
	assert.equal(fm(`${F}/Whiteboard.md`).fn_type, "photo");
	assert.equal(plugin._data.notes[ID.photo].imagePath, att[0]);
	assert.equal(plugin._data.notes[ID.photo].imageMime, "image/jpeg");
	assert.equal(plugin._data.notes[ID.photo].type, "photo");
	assert.deepEqual(notices, ["Fleeting Notes: 1 new"]);
	assert.equal(sentByOb().length, 0);
});

await step("photo note local edit: image embed kept out of the body, image sent inline, type stays photo", async () => {
	tick();
	const p = `${F}/Whiteboard.md`;
	await v.userWrite(p, read(p).replace("from the meeting", "from the meeting, todo: follow up"));
	await sync();
	const [got] = app_.receive();
	assert.equal(got.id, ID.photo);
	assert.equal(got.body, "from the meeting, todo: follow up");
	assert.equal(got.type, "photo");
	assert.equal(got.imageMime, "image/jpeg");
	assert.equal(got.image, PHOTO.toString("base64"));
	assert.equal(got.audio, undefined);
	assert.ok(read(p).includes("![["));
});

await step("photo attachment renamed in Obsidian → still tracked and sent", async () => {
	tick();
	const old = plugin._data.notes[ID.photo].imagePath;
	const target = `${ATT}/whiteboard.jpg`;
	await app.fileManager.renameFile(v.getAbstractFileByPath(old), target);
	assert.equal(plugin._data.notes[ID.photo].imagePath, target);
	const p = `${F}/Whiteboard.md`;
	await v.userWrite(p, read(p).replace(/!\[\[[^\]]+\]\]/, "![[whiteboard.jpg]]").replace("follow up", "follow up!"));
	await sync();
	const [got] = app_.receive();
	assert.equal(got.body, "from the meeting, todo: follow up!");
	assert.equal(got.image, PHOTO.toString("base64"));
});

await step("photo with a template saved before ${image} existed → embedded anyway, body clean", async () => {
	const saved = plugin.settings.template;
	plugin.settings.template = saved.replace("${audio}\n${image}\n", "${audio}\n");
	assert.ok(!plugin.settings.template.includes("${image}"));
	app_.send(note({ id: ID.photo2, title: "Receipt", type: "photo", body: "", imageMime: "image/png", image: PHOTO.toString("base64") }));
	await sync();
	const att = files(ATT).find((x) => x.includes("88888888"));
	assert.match(att, /\.png$/);
	assert.ok(read(`${F}/Receipt.md`).includes(`---\n![[${att.split("/").pop()}]]\n`));
	tick();
	const p = `${F}/Receipt.md`;
	await v.userWrite(p, read(p) + "\nlunch with team\n");
	await sync();
	const [got] = app_.receive();
	assert.equal(got.body, "lunch with team");
	assert.equal(got.type, "photo");
	assert.equal(got.imageMime, "image/png");
	plugin.settings.template = saved;
});

await step("photo tombstones → files and images moved to trash, no echo", async () => {
	const imgs = files(ATT);
	assert.equal(imgs.length, 2);
	app_.send(note({ id: ID.photo, title: "Whiteboard", type: "photo", deleted: true }));
	app_.send(note({ id: ID.photo2, title: "Receipt", type: "photo", deleted: true }));
	await sync();
	assert.equal(v.getAbstractFileByPath(`${F}/Whiteboard.md`), null);
	assert.equal(v.getAbstractFileByPath(`${F}/Receipt.md`), null);
	for (const i of imgs) assert.ok(v.trashed.includes(i));
	assert.equal(files(ATT).length, 0);
	assert.equal(sentByOb().length, 0);
	assert.deepEqual(notices, ["Fleeting Notes: 2 removed"]);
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
	plugin = new Plugin(app, { id: "fleeting-notes-relay" });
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

await step("attachments folder setting: used when filled in, Obsidian's location when empty", async () => {
	plugin.settings.attachmentsFolder = "Media/Fleeting";
	const id = "99999999-9999-4999-8999-999999999999";
	app_.send(note({ id, title: "Snap", type: "photo", body: "", imageMime: "image/png", image: PHOTO.toString("base64"), mode: "push" }));
	await sync();
	const att = files("Media/Fleeting");
	assert.equal(att.length, 1);
	assert.match(att[0], /99999999\.png$/);
	plugin.settings.attachmentsFolder = "";
	app.fileManager.attachmentFolderPath = "./assets"; // "In subfolder under current folder"
	const id2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	app_.send(note({ id: id2, title: "Snap 2", type: "photo", body: "", imageMime: "image/png", image: PHOTO.toString("base64"), mode: "push" }));
	await sync();
	const got = files(`${F}/assets`);
	assert.equal(got.length, 1, "next to the note, as Obsidian is set up");
	assert.match(got[0], /aaaaaaaa\.png$/);
	app.fileManager.attachmentFolderPath = ATT;
});

await step("unload clears pending timers", async () => {
	const cleared = [];
	const st = globalThis.setTimeout;
	const ct = globalThis.clearTimeout;
	let n = 100;
	globalThis.setTimeout = () => ++n;
	globalThis.clearTimeout = (t) => cleared.push(t);
	const f = v.getMarkdownFiles().find((x) => plugin._data.notes[Object.keys(plugin._data.notes).find((k) => plugin._data.notes[k].path === x.path)]?.mode === "sync");
	await v.trash(f, true); // a sync note deleted locally → a sync is scheduled
	plugin.onunload();
	assert.ok(cleared.includes(101), "the delete-triggered sync timer is cleared");
	globalThis.setTimeout = st;
	globalThis.clearTimeout = ct;
	await sync(false); // the tombstone still goes out at the next sync
	for (const ep of [PHONE, "d:tablet"]) rack(ep, rinbox(ep).map((m) => m.id)); // devices pick it up
	await sync(false);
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
