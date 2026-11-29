// Minimal in-memory stand-in for the Obsidian API — just enough to run the plugin's
// sync logic under node. Used only by test/run.mjs.
import YAML from "yaml";

export const clock = { now: 1_800_000_000_000 };
export const notices = [];
export const net = { handler: null };

export class Notice {
	constructor(msg) {
		notices.push(msg);
	}
}

export function normalizePath(p) {
	return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}
export function parseYaml(s) {
	return YAML.parse(s);
}
export function stringifyYaml(o) {
	return YAML.stringify(o);
}
export async function requestUrl(req) {
	if (!net.handler) throw new Error("net::ERR_INTERNET_DISCONNECTED");
	return net.handler(req);
}

export class TAbstractFile {}
export class TFolder extends TAbstractFile {
	constructor(path) {
		super();
		this.path = path;
		this.name = path.split("/").pop();
	}
}
export class TFile extends TAbstractFile {
	constructor(path) {
		super();
		this.setPath(path);
		this.stat = { ctime: clock.now, mtime: clock.now, size: 0 };
	}
	setPath(path) {
		this.path = path;
		this.name = path.split("/").pop();
		const i = this.name.lastIndexOf(".");
		this.basename = i > 0 ? this.name.slice(0, i) : this.name;
		this.extension = i > 0 ? this.name.slice(i + 1) : "";
	}
}

class Events {
	constructor() {
		this.handlers = {};
	}
	on(name, cb) {
		(this.handlers[name] ||= []).push(cb);
		return { name, cb };
	}
	trigger(name, ...args) {
		for (const cb of this.handlers[name] || []) cb(...args);
	}
}

export class Vault extends Events {
	constructor() {
		super();
		this.files = new Map(); // path -> TFile|TFolder
		this.data = new Map(); // path -> string | ArrayBuffer
		this.trashed = [];
	}
	getAbstractFileByPath(p) {
		return this.files.get(normalizePath(p)) || null;
	}
	getMarkdownFiles() {
		return [...this.files.values()].filter((f) => f instanceof TFile && f.extension === "md");
	}
	getAllLoadedFiles() {
		return [...this.files.values()];
	}
	async createFolder(p) {
		if (this.files.has(p)) throw new Error("Folder already exists");
		this.files.set(p, new TFolder(p));
	}
	_parentOk(p) {
		const d = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
		if (d && !(this.files.get(d) instanceof TFolder)) throw new Error(`Parent folder missing: ${d}`);
	}
	async create(p, content) {
		p = normalizePath(p);
		if (this.files.has(p)) throw new Error("File already exists: " + p);
		this._parentOk(p);
		const f = new TFile(p);
		this.files.set(p, f);
		this.data.set(p, content);
		this.trigger("create", f);
		return f;
	}
	async createBinary(p, data) {
		return this.create(p, data);
	}
	async read(f) {
		return this.data.get(f.path);
	}
	async readBinary(f) {
		return this.data.get(f.path);
	}
	async modify(f, content) {
		this.data.set(f.path, content);
		f.stat.mtime = clock.now;
		this.trigger("modify", f);
	}
	async modifyBinary(f, data) {
		return this.modify(f, data);
	}
	async trash(f, system) {
		this.files.delete(f.path);
		this.data.delete(f.path);
		this.trashed.push(f.path);
		this.trigger("delete", f);
	}
	async delete(f) {
		return this.trash(f, false);
	}
	async rename(f, newPath) {
		const old = f.path;
		if (this.files.has(newPath)) throw new Error("Destination exists");
		this._parentOk(newPath);
		const content = this.data.get(old);
		this.files.delete(old);
		this.data.delete(old);
		f.setPath(newPath);
		this.files.set(newPath, f);
		this.data.set(newPath, content);
		this.trigger("rename", f, old);
	}
	// test helper: write as a user would
	async userWrite(path, content) {
		const f = this.getAbstractFileByPath(path);
		if (f) return this.modify(f, content);
		return this.create(path, content);
	}
}

export class MetadataCache {
	constructor(vault) {
		this.vault = vault;
	}
	getFileCache(f) {
		const c = this.vault.data.get(f.path);
		if (typeof c !== "string") return null;
		const m = /^---\n([\s\S]*?)\n---/.exec(c);
		if (!m) return {};
		try {
			return { frontmatter: YAML.parse(m[1]) };
		} catch {
			return {};
		}
	}
}

export class App {
	constructor() {
		this.vault = new Vault();
		this.metadataCache = new MetadataCache(this.vault);
		this.activeFile = null;
		this.workspace = {
			onLayoutReady: (cb) => cb(),
			getActiveFile: () => this.activeFile,
		};
		this.fileManager = { renameFile: (f, p) => this.vault.rename(f, p) };
	}
}

function fakeEl() {
	const el = {
		text: "",
		classes: new Set(),
		setText(t) {
			el.text = t;
		},
		addClass(...c) {
			c.forEach((x) => el.classes.add(x));
		},
		removeClass(...c) {
			c.forEach((x) => el.classes.delete(x));
		},
		setAttr() {},
		onClickEvent() {},
	};
	return el;
}

export class Plugin {
	constructor(app, manifest) {
		this.app = app;
		this.manifest = manifest;
		this.commands = [];
		this._data = null;
	}
	async loadData() {
		return this._data ? JSON.parse(JSON.stringify(this._data)) : null;
	}
	async saveData(d) {
		this._data = JSON.parse(JSON.stringify(d));
	}
	addRibbonIcon() {
		return fakeEl();
	}
	addCommand(c) {
		this.commands.push(c);
		return c;
	}
	addStatusBarItem() {
		return (this.statusBar = fakeEl());
	}
	addSettingTab() {}
	registerEvent() {}
	registerInterval(id) {
		return id;
	}
}

export class PluginSettingTab {
	constructor(app, plugin) {
		this.app = app;
		this.plugin = plugin;
	}
}
export class Setting {}
export class TextComponent {}
export class AbstractInputSuggest {}
