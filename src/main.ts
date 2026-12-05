import {
	Notice,
	Plugin,
	TAbstractFile,
	TFile,
	TFolder,
	normalizePath,
	parseYaml,
	stringifyYaml,
} from "obsidian";
import { ApiError, FleetingApi, FleetingNote, InMessage, NetworkError, NoteMode, NoteType, OutMessage } from "./api";
import { KeyMismatchError, KEY_OUT_OF_DATE_MESSAGE } from "./connection";

export { testConnection } from "./connection";
import { NoteKeys, OLD_KEY_MESSAGE, INVALID_KEY_MESSAGE, b64Decode, b64Encode, deriveKeys, noteRef, open, parseConnectionKey, seal } from "./crypto";
import { DEFAULT_SETTINGS, FleetingSettings, FleetingSettingTab, SERVER_URL, describeError } from "./settings";
import { extractContent, parseTags, renderTemplate } from "./template";
import {
	DATE_PREFIX,
	audioExtension,
	imageExtension,
	dirname,
	hash,
	hm,
	joinPath,
	normBody,
	safeFileName,
	splitFrontmatter,
	uuid,
	ymd,
} from "./util";

/** What we remember about every note we wrote into the vault. */
interface TrackedNote {
	path: string; // current vault path of the .md file
	mode: NoteMode;
	type: NoteType;
	updated: number; // updatedAt of the version the file reflects
	createdAt: number;
	title: string; // title of the last synced version
	basename: string; // file basename right after the last sync (detects renames)
	hash: string; // hash of body+pinned right after the last sync (detects edits)
	mtime?: number; // file mtime right after the plugin last wrote it
	pinned?: boolean;
	audioPath?: string;
	audioMime?: string;
	audioDuration?: number;
	imagePath?: string;
	imageMime?: string;
	renamedAt?: number; // set when the user renamed the file in Obsidian
	from?: string; // endpoint the current version came from (it doesn't need it seeded back)
	baseAt?: number; // edited here: the version the edit was made on
}

/** A message to send (no msgId yet) or one sent and still tracked (msgId set). */
interface OutItem {
	id: string; // note id
	to: "all" | string[];
	msgId?: string;
}

/** A deleted sync note, kept so an older copy can't bring it back. */
interface Tombstone {
	updatedAt: number;
	title: string;
	type: NoteType;
	createdAt: number;
}

interface PluginData {
	settings: FleetingSettings;
	lastSync: number;
	notes: Record<string, TrackedNote>;
	outbox: OutItem[];
	tombstones: Record<string, Tombstone>;
	received: Record<string, number>; // push note id -> when it arrived (never create it twice)
	peers: string[]; // endpoint ids already seeded
	self: string; // our endpoint id (from whoami)
}

interface RunStats {
	created: number;
	updated: number;
	deleted: number;
	uploaded: number;
	failed: number;
}

const FOLDER_DEFAULT_TITLE = "Untitled fleeting note";
const DAY = 86_400_000;
const KEEP_TOMBSTONES = 90 * DAY;
const MAX_DATA_CHARS = Math.floor((12 * 1024 * 1024 * 4) / 3); // server limit per message
const MAX_BATCH_CHARS = 20 * 1024 * 1024; // stay below 25 MB per request
const MAX_BATCH_COUNT = 200;

export default class FleetingNotesPlugin extends Plugin {
	settings: FleetingSettings = { ...DEFAULT_SETTINGS };
	private data_: PluginData = emptyData(this.settings);
	private statusEl: HTMLElement | null = null;
	private intervalId: number | null = null;
	private timers = new Set<number>();
	private syncing: Promise<void> | null = null;
	private inProgress = false;
	private expectedRenames = new Set<string>();
	private lastErrorShown = "";
	private keyWarned = false;
	private fnIdIndex: Map<string, TFile> | null = null;
	private session: { raw: string; token: string; keys: NoteKeys; checked: boolean } | null = null;

	async onload(): Promise<void> {
		await this.loadPluginData();

		this.addSettingTab(new FleetingSettingTab(this.app, this));

		this.addRibbonIcon("refresh-cw", "Sync now (Fleeting Notes Relay)", () => void this.sync(true));

		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => void this.sync(true),
		});

		this.addCommand({
			id: "send-current-note",
			name: "Send current note to the app (two-way sync)",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md") return false;
				if (!checking) void this.sendCurrentNote(file);
				return true;
			},
		});

		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("fleeting-notes-status");
		this.statusEl.onClickEvent(() => void this.sync(true));
		this.renderStatus();

		this.registerEvent(this.app.vault.on("rename", (f, oldPath) => this.onRename(f, oldPath)));
		this.registerEvent(this.app.vault.on("delete", (f) => this.onDelete(f)));

		this.restartInterval();

		this.app.workspace.onLayoutReady(() => {
			if (this.settings.syncOnStartup && this.settings.connectionKey) {
				// Give the metadata cache a moment to settle.
				this.later(() => void this.sync(false), 3000);
			}
		});
	}

	onunload(): void {
		if (this.intervalId !== null) window.clearInterval(this.intervalId);
		for (const t of this.timers) window.clearTimeout(t);
		this.timers.clear();
	}

	/** window.setTimeout that is cleared when the plugin unloads. */
	private later(fn: () => void, ms: number): void {
		const t = window.setTimeout(() => {
			this.timers.delete(t);
			fn();
		}, ms);
		this.timers.add(t);
	}

	// ---------------------------------------------------------------- data

	private async loadPluginData(): Promise<void> {
		const raw = ((await this.loadData()) || {}) as Partial<PluginData> & {
			pendingDeletes?: { id: string; updatedAt: number }[];
		};
		this.settings = Object.assign({}, DEFAULT_SETTINGS, raw.settings || {});
		delete (this.settings as unknown as Record<string, unknown>).intervalMinutes; // pre-release setting
		delete (this.settings as unknown as Record<string, unknown>).serverUrl; // no longer configurable
		this.data_ = {
			settings: this.settings,
			lastSync: typeof raw.lastSync === "number" ? raw.lastSync : 0,
			notes: raw.notes || {},
			outbox: Array.isArray(raw.outbox) ? raw.outbox : [],
			tombstones: raw.tombstones || {},
			received: raw.received || {},
			peers: Array.isArray(raw.peers) ? raw.peers : [],
			self: typeof raw.self === "string" ? raw.self : "",
		};
		// Deletions queued by an older build.
		for (const d of raw.pendingDeletes || []) {
			this.data_.tombstones[d.id] = { updatedAt: d.updatedAt, title: "", type: "text", createdAt: d.updatedAt };
			this.enqueue(d.id, "all");
		}
	}

	private async persist(): Promise<void> {
		this.data_.settings = this.settings;
		await this.saveData(this.data_);
	}

	async saveSettings(): Promise<void> {
		await this.persist();
	}

	restartInterval(): void {
		if (this.intervalId !== null) {
			window.clearInterval(this.intervalId);
			this.intervalId = null;
		}
		const sec = this.settings.intervalSeconds;
		if (sec > 0) {
			this.intervalId = window.setInterval(() => void this.sync(false), Math.max(10, sec) * 1000);
			this.registerInterval(this.intervalId);
		}
	}

	// -------------------------------------------------------------- status

	private renderStatus(error?: string): void {
		if (!this.statusEl) return;
		this.statusEl.removeClass("is-error");
		if (error) {
			this.statusEl.setText(`Fleeting: ${error}`);
			this.statusEl.addClass("is-error");
			this.statusEl.setAttr("aria-label", error);
		} else if (this.inProgress) {
			this.statusEl.setText("Fleeting: syncing…");
		} else if (this.data_.lastSync) {
			this.statusEl.setText(`Fleeting: ${hm(this.data_.lastSync)}`);
			this.statusEl.setAttr("aria-label", `Last synced ${new Date(this.data_.lastSync).toLocaleString()}`);
		} else {
			this.statusEl.setText("Fleeting: not synced");
		}
	}

	// ---------------------------------------------------------------- sync

	/** Run a sync. `manual` = user asked for it (show notices even for "nothing new"). */
	sync(manual: boolean): Promise<void> {
		if (this.syncing) {
			if (manual) new Notice("Fleeting Notes: sync already running");
			return this.syncing;
		}
		const parsed = parseConnectionKey(this.settings.connectionKey);
		if (!parsed.ok) {
			const msg =
				parsed.reason === "empty"
					? "set a connection key in the plugin settings first"
					: parsed.reason === "old"
						? OLD_KEY_MESSAGE
						: INVALID_KEY_MESSAGE;
			if (manual || msg !== this.lastErrorShown) new Notice(`Fleeting Notes: ${msg}`, 8000);
			if (parsed.reason !== "empty") this.lastErrorShown = msg;
			this.renderStatus(parsed.reason === "empty" ? "no key" : parsed.reason === "old" ? "old key" : "key invalid");
			return Promise.resolve();
		}
		this.syncing = this.runSyncOnce(manual, parsed.token, parsed.K);
		return this.syncing;
	}

	private async runSyncOnce(manual: boolean, token: string, K: Uint8Array): Promise<void> {
		try {
			await this.runSync(manual, token, K);
		} finally {
			this.syncing = null;
		}
	}

	private async runSync(manual: boolean, token: string, K: Uint8Array): Promise<void> {
		const api = new FleetingApi(SERVER_URL, token);
		const stats: RunStats = { created: 0, updated: 0, deleted: 0, uploaded: 0, failed: 0 };
		this.fnIdIndex = null;
		this.inProgress = true;
		this.renderStatus();
		try {
			const keys = await this.keysFor(api, token, K);
			await this.scanLocalChanges();
			await this.checkStatus(api);
			const keyProblem = await this.receive(api, keys, stats);
			await this.seedNewPeers(api);
			await this.flushOutbox(api, keys, stats);
			this.expire();

			this.data_.lastSync = Date.now();
			await this.persist();
			this.lastErrorShown = "";
			this.inProgress = false;
			if (keyProblem) {
				if (manual || !this.keyWarned) new Notice(`Fleeting Notes: ${KEY_OUT_OF_DATE_MESSAGE}`, 10000);
				this.keyWarned = true;
				this.renderStatus("key out of date");
			} else {
				this.renderStatus(stats.failed ? `${stats.failed} failed` : undefined);
			}

			const summary = summarize(stats);
			if (summary) new Notice(`Fleeting Notes: ${summary}`);
			else if (manual && !keyProblem) new Notice("Fleeting Notes: up to date");
		} catch (e) {
			try {
				await this.persist();
			} catch {
				// Already failing; the error below is what the user needs to see.
			}
			this.inProgress = false;
			this.handleError(e, manual);
		} finally {
			this.inProgress = false;
			this.fnIdIndex = null;
		}
	}

	/** Derive the note keys (once per key) and check them against the account (once per session). */
	private async keysFor(api: FleetingApi, token: string, K: Uint8Array): Promise<NoteKeys> {
		const raw = this.settings.connectionKey;
		if (!this.session || this.session.raw !== raw) {
			this.session = { raw, token, keys: await deriveKeys(K), checked: false };
			this.keyWarned = false;
		}
		if (!this.session.checked) {
			const who = await api.whoami();
			if (who.kid !== this.session.keys.kid) throw new KeyMismatchError();
			if (who.self !== this.data_.self) {
				// A different connection (new key): the server doesn't know our old messages.
				this.data_.self = who.self;
				this.data_.peers = [];
				for (const item of this.data_.outbox) delete item.msgId;
			}
			this.session.checked = true;
		}
		return this.session.keys;
	}

	private handleError(e: unknown, manual: boolean): void {
		const msg = describeError(e);
		if (e instanceof NetworkError) {
			// Offline etc.: retried silently at the next interval.
			this.renderStatus("offline");
			if (manual) new Notice(`Fleeting Notes: ${msg}`);
			return;
		}
		if (e instanceof KeyMismatchError || (e instanceof ApiError && e.status === 401)) {
			this.session = null; // check again next time
		}
		this.renderStatus(
			e instanceof KeyMismatchError || (e instanceof ApiError && e.status === 409)
				? "key mismatch"
				: e instanceof ApiError && e.status === 401
					? "key invalid"
					: e instanceof ApiError && e.status === 402
						? "subscription needed"
						: e instanceof ApiError && e.status === 507
							? "server busy"
							: "error",
		);
		// Don't repeat the same notice on every automatic run.
		if (manual || msg !== this.lastErrorShown) new Notice(`Fleeting Notes: ${msg}`, 8000);
		this.lastErrorShown = msg;
		console.error("Fleeting Notes sync failed:", e instanceof ApiError ? `HTTP ${e.status} ${e.message}` : msg);
	}

	// ------------------------------------------------------------ outbox

	/** Queue note `id` to be sent. "all" supersedes any unsent per-peer copy. */
	private enqueue(id: string, to: "all" | string[]): void {
		const box = this.data_.outbox;
		const unsent = box.filter((i) => i.id === id && !i.msgId);
		if (to === "all") {
			this.data_.outbox = box.filter((i) => !(i.id === id && !i.msgId));
			this.data_.outbox.push({ id, to: "all" });
			return;
		}
		if (unsent.some((i) => i.to === "all")) return;
		const list = unsent.find((i) => Array.isArray(i.to));
		if (list && Array.isArray(list.to)) {
			for (const p of to) if (!list.to.includes(p)) list.to.push(p);
		} else {
			box.push({ id, to: to.slice() });
		}
	}

	private dropUnsent(id: string, onlyAll: boolean): void {
		this.data_.outbox = this.data_.outbox.filter((i) => !(i.id === id && !i.msgId && (!onlyAll || i.to === "all")));
	}

	/** Step 1: ask what became of the messages we sent. */
	private async checkStatus(api: FleetingApi): Promise<void> {
		const tracked = this.data_.outbox.filter((i) => i.msgId);
		for (let i = 0; i < tracked.length; i += 1000) {
			const chunk = tracked.slice(i, i + 1000);
			const { status } = await api.status(chunk.map((x) => x.msgId as string));
			for (const item of chunk) {
				const s = status[item.msgId as string];
				if (s === "done") this.data_.outbox = this.data_.outbox.filter((x) => x !== item);
				else if (s === "unknown") {
					// Server restarted or the message expired: send again (unless a newer copy is queued).
					delete item.msgId;
					const dupe = this.data_.outbox.find(
						(x) => x !== item && x.id === item.id && !x.msgId && (x.to === "all" || x.to === item.to),
					);
					if (dupe) this.data_.outbox = this.data_.outbox.filter((x) => x !== item);
				}
			}
		}
	}

	/** Step 3: send everything queued, in batches. */
	private async flushOutbox(api: FleetingApi, keys: NoteKeys, stats: RunStats): Promise<void> {
		let batch: { item: OutItem; msg: OutMessage }[] = [];
		let size = 0;
		const flush = async () => {
			if (batch.length) await this.sendBatch(api, batch, stats);
			batch = [];
			size = 0;
		};
		for (const item of this.data_.outbox.filter((i) => !i.msgId)) {
			const note = await this.buildNote(item.id);
			if (!note) {
				this.data_.outbox = this.data_.outbox.filter((x) => x !== item);
				continue;
			}
			const data = await seal(keys, note);
			if (data.length > MAX_DATA_CHARS) {
				this.data_.outbox = this.data_.outbox.filter((x) => x !== item);
				new Notice(`Fleeting Notes: “${note.title || "a note"}” is too large to send (max 12 MB).`, 8000);
				continue;
			}
			if (batch.length && (size + data.length > MAX_BATCH_CHARS || batch.length >= MAX_BATCH_COUNT)) await flush();
			batch.push({ item, msg: { to: item.to, ref: await noteRef(keys, item.id), kid: keys.kid, data } });
			size += data.length;
		}
		await flush();
	}

	private async sendBatch(api: FleetingApi, batch: { item: OutItem; msg: OutMessage }[], stats: RunStats): Promise<void> {
		let results: { id: string; recipients: number }[];
		try {
			results = (await api.send(batch.map((b) => b.msg))).results;
		} catch (e) {
			if (e instanceof ApiError && e.status === 413) {
				if (batch.length > 1) {
					const half = Math.ceil(batch.length / 2);
					await this.sendBatch(api, batch.slice(0, half), stats);
					await this.sendBatch(api, batch.slice(half), stats);
					return;
				}
				this.data_.outbox = this.data_.outbox.filter((x) => x !== batch[0].item);
				new Notice("Fleeting Notes: a note is too large to send.", 8000);
				return;
			}
			throw e;
		}
		batch.forEach((b, i) => {
			const r = results[i];
			if (!r) return;
			if (b.item.to === "all") stats.uploaded++;
			if (r.recipients > 0) b.item.msgId = r.id;
			else this.data_.outbox = this.data_.outbox.filter((x) => x !== b.item); // nobody to deliver to
		});
		await this.persist();
	}

	/** The current state of note `id` as a note object, or null when there's nothing to send. */
	private async buildNote(id: string): Promise<FleetingNote | null> {
		const entry = this.data_.notes[id];
		const tomb = this.data_.tombstones[id];
		if (!entry && tomb) {
			return {
				id,
				title: tomb.title,
				type: tomb.type,
				body: "",
				pinned: false,
				mode: "sync",
				createdAt: tomb.createdAt,
				updatedAt: tomb.updatedAt,
				deleted: true,
			};
		}
		if (!entry || entry.mode !== "sync") return null; // push notes are never sent from Obsidian
		const file = this.resolveFile(id, entry);
		if (!file) return null;
		const local = this.parseLocal(await this.app.vault.read(file), entry, id);
		const note: FleetingNote = {
			id,
			title: entry.title,
			type: entry.type,
			body: local.body,
			pinned: local.pinned,
			mode: "sync",
			createdAt: entry.createdAt,
			updatedAt: entry.updated,
			deleted: false,
		};
		if (entry.baseAt) note.baseAt = entry.baseAt;
		if (entry.type === "voice") {
			if (entry.audioMime) note.audioMime = entry.audioMime;
			if (typeof entry.audioDuration === "number") note.audioDuration = entry.audioDuration;
			const audio = entry.audioPath && this.app.vault.getAbstractFileByPath(entry.audioPath);
			if (audio instanceof TFile) note.audio = b64Encode(new Uint8Array(await this.app.vault.readBinary(audio)));
		}
		if (entry.type === "photo") {
			if (entry.imageMime) note.imageMime = entry.imageMime;
			const image = entry.imagePath && this.app.vault.getAbstractFileByPath(entry.imagePath);
			if (image instanceof TFile) note.image = b64Encode(new Uint8Array(await this.app.vault.readBinary(image)));
		}
		return note;
	}

	/** Step 4: a peer we haven't seen gets all our live sync notes. */
	private async seedNewPeers(api: FleetingApi): Promise<void> {
		const { peers } = await api.peers();
		const known = new Set(this.data_.peers);
		const fresh = peers.map((p) => p.id).filter((p) => !known.has(p) && p !== this.data_.self);
		if (fresh.length) {
			for (const id of Object.keys(this.data_.notes)) {
				const entry = this.data_.notes[id];
				if (entry.mode !== "sync") continue;
				const to = fresh.filter((p) => p !== entry.from);
				if (to.length) this.enqueue(id, to);
			}
		}
		this.data_.peers = peers.map((p) => p.id);
	}

	private expire(): void {
		const cutoff = Date.now() - KEEP_TOMBSTONES;
		for (const [id, t] of Object.entries(this.data_.tombstones)) {
			if (t.updatedAt < cutoff && !this.data_.outbox.some((i) => i.id === id)) delete this.data_.tombstones[id];
		}
		for (const [id, at] of Object.entries(this.data_.received)) if (at < cutoff) delete this.data_.received[id];
	}

	// ------------------------------------------------------------- inbox

	/** Step 2: fetch, decrypt, write, then ack. Returns true if some message couldn't be read. */
	private async receive(api: FleetingApi, keys: NoteKeys, stats: RunStats): Promise<boolean> {
		let keyProblem = false;
		const skip = new Set<string>(); // couldn't write: leave for next time
		for (let round = 0; round < 50; round++) {
			const { messages, more } = await api.inbox();
			const acks: string[] = [];
			for (const m of messages) {
				if (skip.has(m.id)) continue;
				const note = await this.decrypt(keys, m);
				if (!note) {
					keyProblem = true;
					skip.add(m.id);
					continue;
				}
				try {
					await this.applyIncoming(note, m.from, stats);
					acks.push(m.id);
				} catch (e) {
					stats.failed++;
					skip.add(m.id);
					console.error("Fleeting Notes: could not write note", note.id, e instanceof Error ? e.message : "");
				}
			}
			if (acks.length) {
				await this.persist(); // the vault and our state first, then tell the server
				await api.ack(acks);
			}
			if (!more || !acks.length) break;
		}
		return keyProblem;
	}

	private async decrypt(keys: NoteKeys, m: InMessage): Promise<FleetingNote | null> {
		if (m.kid !== keys.kid) return null;
		try {
			const msg = await open(keys, m.data);
			const n = msg.note as FleetingNote;
			if (msg.v !== 1 || !n || typeof n.id !== "string" || !n.id || typeof n.updatedAt !== "number") return null;
			if (n.mode !== "push" && n.mode !== "sync") return null;
			return {
				...n,
				title: typeof n.title === "string" ? n.title : "",
				body: typeof n.body === "string" ? n.body : "",
				type: n.type === "voice" || n.type === "bullet" || n.type === "photo" ? n.type : "text",
				pinned: !!n.pinned,
				deleted: !!n.deleted,
				createdAt: typeof n.createdAt === "number" ? n.createdAt : n.updatedAt,
			};
		} catch {
			return null;
		}
	}

	/** Apply one received note (highest updatedAt wins; push notes are created once). */
	private async applyIncoming(note: FleetingNote, from: string, stats: RunStats): Promise<void> {
		const id = note.id;
		const entry = this.data_.notes[id];
		if (note.mode === "push" || entry?.mode === "push") {
			// One-way: create it once, never change it afterwards.
			if (note.deleted || this.data_.received[id] || entry || this.findByFnId(id)) {
				if (!note.deleted && !this.data_.received[id]) this.data_.received[id] = Date.now();
				return;
			}
			await this.writeNote({ ...note, mode: "push" }, stats, from);
			this.data_.received[id] = Date.now();
			return;
		}

		const tomb = this.data_.tombstones[id];
		if (tomb && note.updatedAt <= tomb.updatedAt) {
			// Older than our deletion: the sender should learn it's gone.
			if (note.updatedAt < tomb.updatedAt && !note.deleted) this.enqueue(id, [from]);
			return;
		}

		if (note.deleted) {
			// Two-way note deleted elsewhere → move local copy to the trash.
			const file = entry ? this.resolveFile(id, entry) : this.findByFnId(id);
			this.data_.tombstones[id] = { updatedAt: note.updatedAt, title: note.title, type: note.type, createdAt: note.createdAt };
			this.dropUnsent(id, false);
			delete this.data_.notes[id]; // first, so onDelete doesn't echo it back
			if (file) {
				await this.app.fileManager.trashFile(file);
				stats.deleted++;
			}
			const audio = entry?.audioPath && this.app.vault.getAbstractFileByPath(entry.audioPath);
			if (audio instanceof TFile) await this.app.fileManager.trashFile(audio);
			const image = entry?.imagePath && this.app.vault.getAbstractFileByPath(entry.imagePath);
			if (image instanceof TFile) await this.app.fileManager.trashFile(image);
			return;
		}

		if (entry && this.resolveFile(id, entry) && note.updatedAt <= entry.updated) {
			// We have this or a newer version. If ours is newer and not on its way, send it to them.
			if (note.updatedAt < entry.updated && !this.data_.outbox.some((i) => i.id === id && !i.msgId && i.to === "all")) {
				this.enqueue(id, [from]);
			}
			return;
		}
		delete this.data_.tombstones[id];
		this.dropUnsent(id, true); // a newer version arrived: our pending edit lost
		await this.writeNote(note, stats, from);
	}

	/**
	 * Write a note into the vault (create, or update the file we have). `force` writes even when the
	 * file already reflects this version (used after local edits to refresh fn_updated).
	 */
	private async writeNote(note: FleetingNote, stats: RunStats | null, from: string | undefined, force = false): Promise<void> {
		let entry: TrackedNote | undefined = this.data_.notes[note.id];
		let file = entry ? this.resolveFile(note.id, entry) : this.findByFnId(note.id);
		if (entry && !file) entry = undefined;

		if (!entry && file) {
			// File with this fn_id exists but we lost track of it (e.g. fresh data.json).
			entry = this.entryFromFile(note, file);
		}
		if (entry && file && !force && note.updatedAt <= entry.updated) return;

		const body = note.body || "";
		const isNew = !file;
		let newPath: string | null = null;
		if (!file) {
			const folder = normalizePath(this.settings.folder);
			await this.ensureFolder(folder);
			newPath = this.uniquePath(folder, this.baseName(note), null);
		} else if (entry && note.title !== entry.title) {
			// Title changed elsewhere → rename (within whatever folder the user keeps it in).
			const target = this.uniquePath(dirname(file.path), this.baseName(note), file);
			if (target !== file.path) {
				this.expectedRenames.add(target);
				await this.app.fileManager.renameFile(file, target);
			}
		}
		const notePath = file ? file.path : (newPath as string);

		// Voice note audio, carried inline.
		let audioPath = entry?.audioPath;
		if (note.type === "voice" && note.audio) {
			const existing = audioPath ? this.app.vault.getAbstractFileByPath(audioPath) : null;
			if (!(existing instanceof TFile)) audioPath = await this.writeAudio(note, notePath);
		}
		// Photo, carried inline the same way.
		let imagePath = entry?.imagePath;
		if (note.type === "photo" && note.image) {
			const existing = imagePath ? this.app.vault.getAbstractFileByPath(imagePath) : null;
			if (!(existing instanceof TFile)) imagePath = await this.writeImage(note, notePath);
		}

		const rendered = this.renderParts(note, body, audioPath, imagePath);
		if (!file) {
			const fm = this.ownFrontmatter({}, rendered.frontmatter, note);
			const yaml = stringifyYaml(fm).replace(/\s+$/, "");
			file = await this.app.vault.create(notePath, `---\n${yaml}\n---\n${rendered.body}`);
		} else {
			// Body: replace everything after the frontmatter, leave the frontmatter text alone.
			await this.app.vault.process(file, (old) => {
				const split = splitFrontmatter(old);
				let head = split.frontmatter === null ? "" : old.slice(0, old.length - split.body.length);
				if (head && !head.endsWith("\n")) head += "\n";
				const next = head + rendered.body;
				return next === old ? old : next;
			});
			// Frontmatter: only the plugin's own keys (and missing template keys) are touched.
			try {
				await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
					this.ownFrontmatter(fm, rendered.frontmatter, note);
				});
			} catch (e) {
				// Usually invalid YAML the user typed; leave their frontmatter as it is.
				console.error("Fleeting Notes: could not update the frontmatter of", file.path, e instanceof Error ? e.message : "");
			}
		}

		if (stats) {
			if (isNew) stats.created++;
			else stats.updated++;
		}

		this.data_.notes[note.id] = {
			path: file.path,
			mode: note.mode,
			type: note.type,
			updated: note.updatedAt,
			createdAt: note.createdAt,
			title: note.title,
			basename: file.basename,
			hash: hash(normBody(body) + "\n" + String(!!note.pinned)),
			mtime: file.stat.mtime,
			pinned: !!note.pinned,
			audioPath,
			audioMime: note.audioMime ?? entry?.audioMime,
			audioDuration: note.audioDuration ?? entry?.audioDuration,
			imagePath,
			imageMime: note.imageMime ?? entry?.imageMime,
			from,
		};
		if (this.fnIdIndex) this.fnIdIndex.set(note.id, file);
	}

	private writeAudio(note: FleetingNote, notePath: string): Promise<string | undefined> {
		return this.writeAttachment(note, notePath, note.audio as string, audioExtension(note.audioMime), "voice note audio");
	}

	private writeImage(note: FleetingNote, notePath: string): Promise<string | undefined> {
		return this.writeAttachment(note, notePath, note.image as string, imageExtension(note.imageMime), "photo");
	}

	/**
	 * Save inline base64 bytes as `fleeting-YYYYMMDD-<id8>.<ext>`: in the attachments folder from the
	 * settings if one is set, otherwise wherever Obsidian puts attachments for `notePath`.
	 */
	private async writeAttachment(
		note: FleetingNote,
		notePath: string,
		b64: string,
		ext: string,
		what: string,
	): Promise<string | undefined> {
		let bytes: Uint8Array;
		try {
			bytes = b64Decode(b64);
		} catch {
			console.error(`Fleeting Notes: ${what} could not be decoded`, note.id);
			return undefined;
		}
		const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		const name = `fleeting-${ymd(note.createdAt || Date.now())}-${note.id.slice(0, 8)}.${ext}`;
		const custom = this.settings.attachmentsFolder.trim();
		let path: string;
		if (custom) {
			const folder = normalizePath(custom);
			await this.ensureFolder(folder);
			path = normalizePath(joinPath(folder, name));
		} else {
			path = normalizePath(await this.app.fileManager.getAvailablePathForAttachment(name, notePath));
			await this.ensureFolder(dirname(path));
		}
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) await this.app.vault.modifyBinary(existing, data);
		else await this.app.vault.createBinary(path, data);
		return path;
	}

	// ---------------------------------------------------------- local edits

	/** Find tracked sync files edited/renamed in Obsidian since the last sync and queue them. */
	private async scanLocalChanges(): Promise<void> {
		for (const id of Object.keys(this.data_.notes)) {
			const entry = this.data_.notes[id];
			if (entry.mode !== "sync") continue;
			const file = this.resolveFile(id, entry);
			if (!file) {
				// File vanished while the plugin wasn't watching. Don't delete it everywhere
				// (it may just not have been synced to this device yet); forget it.
				delete this.data_.notes[id];
				continue;
			}
			const renamed = file.basename !== entry.basename;
			if (!renamed && file.stat.mtime <= Math.max(entry.updated, entry.mtime || 0)) continue;

			const content = await this.app.vault.read(file);
			const local = this.parseLocal(content, entry, id);
			const changedBody = local.hash !== entry.hash;
			if (!changedBody && !renamed) {
				entry.mtime = file.stat.mtime;
				continue;
			}

			const updatedAt = Math.max(file.stat.mtime, entry.renamedAt || 0);
			if (updatedAt <= entry.updated) continue; // the version we have is newer; LWW
			const title = renamed ? this.titleFromBasename(file.basename) : entry.title;
			const baseAt = entry.updated;
			// Record the edit (refreshes fn_updated in the file), then queue it for everyone.
			await this.writeNote(
				{
					id,
					title,
					type: entry.type,
					body: local.body,
					pinned: local.pinned,
					mode: "sync",
					createdAt: entry.createdAt,
					updatedAt,
					deleted: false,
				},
				null,
				undefined,
				true,
			);
			const edited = this.data_.notes[id];
			if (edited) edited.baseAt = baseAt;
			this.enqueue(id, "all");
		}
	}

	// ------------------------------------------------------------ rendering

	private baseName(note: { title: string; createdAt: number }): string {
		const title = safeFileName(note.title, FOLDER_DEFAULT_TITLE);
		return this.settings.filenameFormat === "date-title" ? `${ymd(note.createdAt || Date.now())} ${title}` : title;
	}

	private titleFromBasename(basename: string): string {
		if (this.settings.filenameFormat === "date-title") return basename.replace(DATE_PREFIX, "").trim() || basename;
		return basename;
	}

	/** Pick `<folder>/<base>.md`, suffixing " 2", " 3"… on collisions. `self` may keep its own path. */
	private uniquePath(folder: string, base: string, self: TFile | null): string {
		for (let i = 1; i < 1000; i++) {
			const name = i === 1 ? `${base}.md` : `${base} ${i}.md`;
			const path = normalizePath(joinPath(folder, name));
			const existing = this.app.vault.getAbstractFileByPath(path);
			if (!existing || existing === self) return path;
			if (self && existing.path.toLowerCase() === self.path.toLowerCase()) return path;
		}
		return normalizePath(joinPath(folder, `${base} ${Date.now()}.md`));
	}

	/** The template filled in for `note`: its frontmatter (parsed) and its body. */
	private renderParts(
		note: FleetingNote,
		body: string,
		audioPath: string | undefined,
		imagePath: string | undefined,
	): { frontmatter: Record<string, unknown>; body: string } {
		const rendered = renderTemplate(this.settings.template, {
			id: note.id,
			title: note.title || "",
			type: note.type,
			mode: note.mode,
			pinned: !!note.pinned,
			createdAt: note.createdAt,
			updatedAt: note.updatedAt,
			audio: embedFor(audioPath),
			image: embedFor(imagePath),
			content: normBody(body),
		});
		return { frontmatter: safeYaml(rendered.frontmatter), body: rendered.body };
	}

	/**
	 * Update frontmatter object `fm` in place: keep whatever the user added/changed, fill in missing
	 * template keys, and always rewrite the keys the plugin owns. Returns `fm`.
	 */
	private ownFrontmatter(fm: Record<string, unknown>, tplFm: Record<string, unknown>, note: FleetingNote): Record<string, unknown> {
		for (const k of Object.keys(tplFm)) if (!(k in fm)) fm[k] = tplFm[k];
		// Keys the plugin owns are always rewritten.
		Object.assign(fm, {
			fn_id: note.id,
			fn_type: note.type,
			fn_mode: note.mode,
			fn_pinned: !!note.pinned,
			updated: new Date(note.updatedAt).toISOString(),
			fn_updated: note.updatedAt,
		});
		if (!("created" in fm)) fm.created = new Date(note.createdAt || Date.now()).toISOString();
		const tags: string[] = [];
		for (const t of [...toList(fm.tags), ...toList(tplFm.tags), ...parseTags(this.settings.extraTags)]) {
			if (!tags.includes(t)) tags.push(t);
		}
		if (tags.length) fm.tags = tags;
		return fm;
	}

	/** Extract what the user can edit (body + pinned) from a vault file. */
	private parseLocal(content: string, entry: TrackedNote | null, id = ""): { body: string; pinned: boolean; hash: string } {
		const split = splitFrontmatter(content);
		const fm = safeYaml(split.frontmatter);
		const pinned = fm.fn_pinned === true || fm.fn_pinned === "true";
		let body: string;
		if (entry) {
			body = extractContent(
				this.settings.template,
				{
					id,
					title: entry.title,
					type: entry.type,
					mode: entry.mode,
					pinned: !!entry.pinned,
					createdAt: entry.createdAt,
					updatedAt: entry.updated,
					audio: embedFor(entry.audioPath),
					image: embedFor(entry.imagePath),
				},
				split.body,
			);
			for (const attachment of [entry.audioPath, entry.imagePath]) {
				if (!attachment) continue;
				// Fallback in case the template changed: drop a leading embed of our audio/photo file.
				const name = attachment.split("/").pop() as string;
				const embed = new RegExp(`^!\\[\\[(?:[^\\]]*/)?${escapeRe(name)}(?:\\|[^\\]]*)?\\]\\][ \\t]*\\n?`);
				body = normBody(body.replace(embed, ""));
			}
		} else {
			body = normBody(split.body);
		}
		return { body, pinned, hash: hash(body + "\n" + String(pinned)) };
	}

	// ------------------------------------------------------------- helpers

	private resolveFile(id: string, entry: TrackedNote): TFile | null {
		const f = this.app.vault.getAbstractFileByPath(entry.path);
		if (f instanceof TFile) return f;
		const found = this.findByFnId(id);
		if (found) entry.path = found.path;
		return found;
	}

	/**
	 * Look up a markdown file by its `fn_id` frontmatter (index built once per run). Only the notes
	 * folder (with its subfolders) and the folders of notes the plugin already tracks are looked at,
	 * never the whole vault.
	 */
	private findByFnId(id: string): TFile | null {
		if (!this.fnIdIndex) {
			const index = new Map<string, TFile>();
			const seen = new Set<string>();
			const add = (f: TFile) => {
				if (f.extension !== "md" || seen.has(f.path)) return;
				seen.add(f.path);
				const fid: unknown = this.app.metadataCache.getFileCache(f)?.frontmatter?.fn_id;
				if (typeof fid === "string") index.set(fid, f);
			};
			const walk = (folder: TFolder, deep: boolean) => {
				for (const child of folder.children) {
					if (child instanceof TFile) add(child);
					else if (deep && child instanceof TFolder) walk(child, true);
				}
			};
			const notesFolder = this.app.vault.getAbstractFileByPath(normalizePath(this.settings.folder));
			if (notesFolder instanceof TFolder) walk(notesFolder, true);
			const dirs = new Set<string>();
			for (const entry of Object.values(this.data_.notes)) {
				const f = this.app.vault.getAbstractFileByPath(entry.path);
				if (f instanceof TFile) add(f);
				dirs.add(dirname(entry.path));
			}
			for (const d of dirs) {
				const folder = d ? this.app.vault.getAbstractFileByPath(d) : this.app.vault.getRoot();
				if (folder instanceof TFolder) walk(folder, false);
			}
			this.fnIdIndex = index;
		}
		const f = this.fnIdIndex.get(id);
		return f && this.app.vault.getAbstractFileByPath(f.path) === f ? f : null;
	}

	private entryFromFile(note: FleetingNote, file: TFile): TrackedNote {
		return {
			path: file.path,
			mode: note.mode,
			type: note.type,
			updated: 0,
			createdAt: note.createdAt,
			title: note.title, // don't rename a file the user already has
			basename: file.basename,
			hash: "",
		};
	}

	private async ensureFolder(path: string): Promise<void> {
		if (!path || path === "/") return;
		const parts = path.split("/");
		let cur = "";
		for (const p of parts) {
			cur = cur ? `${cur}/${p}` : p;
			const existing = this.app.vault.getAbstractFileByPath(cur);
			if (existing instanceof TFolder) continue;
			if (existing) throw new Error(`"${cur}" exists and is not a folder`);
			try {
				await this.app.vault.createFolder(cur);
			} catch (e) {
				// Race / case-insensitive file system: fine if it exists now.
				if (!(this.app.vault.getAbstractFileByPath(cur) instanceof TFolder)) throw e;
			}
		}
	}

	private idByPath(path: string): string | null {
		for (const id of Object.keys(this.data_.notes)) if (this.data_.notes[id].path === path) return id;
		return null;
	}

	// -------------------------------------------------------------- events

	private onRename(file: TAbstractFile, oldPath: string): void {
		let changed = false;
		const selfRename = this.expectedRenames.delete(file.path);
		for (const id of Object.keys(this.data_.notes)) {
			const e = this.data_.notes[id];
			if (e.path === oldPath) {
				e.path = file.path;
				if (!selfRename && file instanceof TFile && file.basename !== e.basename) e.renamedAt = Date.now();
				changed = true;
			} else if (file instanceof TFolder && e.path.startsWith(oldPath + "/")) {
				e.path = file.path + e.path.slice(oldPath.length); // folder moved/renamed
				changed = true;
			}
			if (e.audioPath === oldPath) {
				e.audioPath = file.path;
				changed = true;
			}
			if (e.imagePath === oldPath) {
				e.imagePath = file.path;
				changed = true;
			}
		}
		if (changed) void this.persist();
	}

	private onDelete(file: TAbstractFile): void {
		const now = Date.now();
		let changed = false;
		let tombstoned = false;
		for (const id of Object.keys(this.data_.notes)) {
			const e = this.data_.notes[id];
			if (e.path === file.path || (file instanceof TFolder && e.path.startsWith(file.path + "/"))) {
				if (e.mode === "sync") {
					this.data_.tombstones[id] = { updatedAt: now, title: e.title, type: e.type, createdAt: e.createdAt };
					delete this.data_.notes[id];
					this.enqueue(id, "all");
					tombstoned = true;
				} else {
					delete this.data_.notes[id]; // push note: stays in `received`, so it's never recreated
				}
				changed = true;
			}
		}
		if (!changed) return;
		void this.persist();
		// Tell the other devices soon, without waiting for the next interval.
		if (tombstoned && this.settings.connectionKey && !this.syncing) {
			this.later(() => {
				if (!this.syncing) void this.sync(false);
			}, 2000);
		}
	}

	// ---------------------------------------------------- send current note

	private async sendCurrentNote(file: TFile): Promise<void> {
		if (!parseConnectionKey(this.settings.connectionKey).ok) {
			await this.sync(true); // shows what's wrong with the key
			return;
		}
		const tracked = this.idByPath(file.path);
		if (tracked) {
			new Notice("Fleeting Notes: this note is already connected; syncing");
			await this.sync(true);
			return;
		}
		const content = await this.app.vault.read(file);
		const existingId: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.fn_id;
		const id = typeof existingId === "string" && existingId ? existingId : uuid();
		const local = this.parseLocal(content, null);
		const now = Date.now();
		const createdAt = file.stat.ctime || now;
		try {
			// Track it in place (don't move the user's file), then stamp frontmatter.
			delete this.data_.tombstones[id];
			this.data_.notes[id] = {
				path: file.path,
				mode: "sync",
				type: "text",
				updated: 0,
				createdAt,
				title: file.basename,
				basename: file.basename,
				hash: "",
			};
			await this.writeNote(
				{ id, title: file.basename, type: "text", body: local.body, pinned: local.pinned, mode: "sync", createdAt, updatedAt: now, deleted: false },
				null,
				undefined,
				true,
			);
			this.enqueue(id, "all");
			await this.persist();
			new Notice("Fleeting Notes: note connected (two-way sync); sending");
			await this.sync(false);
		} catch (e) {
			new Notice(`Fleeting Notes: ${describeError(e)}`, 8000);
		}
	}
}

function emptyData(settings: FleetingSettings): PluginData {
	return { settings, lastSync: 0, notes: {}, outbox: [], tombstones: {}, received: {}, peers: [], self: "" };
}

function summarize(s: RunStats): string {
	const parts: string[] = [];
	if (s.created) parts.push(`${s.created} new`);
	if (s.updated) parts.push(`${s.updated} updated`);
	if (s.deleted) parts.push(`${s.deleted} removed`);
	if (s.uploaded) parts.push(`${s.uploaded} sent`);
	if (s.failed) parts.push(`${s.failed} failed`);
	return parts.join(", ");
}

function embedFor(attachmentPath: string | undefined): string {
	return attachmentPath ? `![[${attachmentPath.split("/").pop()}]]` : "";
}

function safeYaml(src: string | null): Record<string, unknown> {
	if (!src) return {};
	try {
		const v: unknown = parseYaml(src);
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function toList(v: unknown): string[] {
	if (Array.isArray(v)) return v.map((x) => String(x).replace(/^#/, ""));
	if (typeof v === "string") return parseTags(v);
	return [];
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
