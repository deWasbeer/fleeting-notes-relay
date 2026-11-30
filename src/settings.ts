import {
	AbstractInputSuggest,
	App,
	PluginSettingTab,
	Setting,
	SettingDefinitionItem,
	TFolder,
	TextAreaComponent,
	TextComponent,
} from "obsidian";
import { DEFAULT_TEMPLATE } from "./template";
import type FleetingNotesPlugin from "./main";
import { ApiError, NetworkError } from "./api";
import { KEY_MISMATCH_MESSAGE, KeyMismatchError, testConnection } from "./connection";
import { parseConnectionKey, OLD_KEY_MESSAGE, INVALID_KEY_MESSAGE } from "./crypto";

export type FilenameFormat = "title" | "date-title";

export interface FleetingSettings {
	serverUrl: string;
	connectionKey: string;
	folder: string;
	attachmentsFolder: string;
	intervalSeconds: number;
	syncOnStartup: boolean;
	filenameFormat: FilenameFormat;
	template: string;
	extraTags: string;
}

export const DEFAULT_SETTINGS: FleetingSettings = {
	serverUrl: "https://www.fleeting-notes.com",
	connectionKey: "",
	folder: "Fleeting notes",
	attachmentsFolder: "", // empty: Obsidian's own attachment location
	intervalSeconds: 30,
	syncOnStartup: true,
	filenameFormat: "title",
	template: DEFAULT_TEMPLATE,
	extraTags: "",
};

/**
 * One row of the settings tab. The same rows feed both the declarative API (Obsidian 1.13+, which
 * also indexes them for settings search) and display() (older Obsidian), so both look the same.
 */
interface SettingRow {
	name: string;
	desc: string;
	aliases?: string[];
	build?: (setting: Setting) => void;
}

export class FleetingSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private plugin: FleetingNotesPlugin,
	) {
		super(app, plugin);
	}

	/** Obsidian 1.13+: rendered declaratively and searchable from the settings search. */
	getSettingDefinitions(): SettingDefinitionItem[] {
		return this.rows().map((row) => ({
			name: row.name,
			desc: row.desc,
			aliases: row.aliases,
			render: (setting: Setting) => renderRow(setting, row),
		}));
	}

	/** Obsidian before 1.13 (newer versions use getSettingDefinitions() instead). */
	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		for (const row of this.rows()) renderRow(new Setting(containerEl), row);
	}

	private rows(): SettingRow[] {
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		return [
			{
				name: "End-to-end encryption",
				desc:
					"Notes are end-to-end encrypted on your devices. The server only passes encrypted messages on " +
					"(held in memory until they are delivered) and never stores or sees your notes. A Fleeting Notes " +
					"account is needed.",
				aliases: ["privacy", "account"],
			},
			{
				name: "Server URL",
				desc: "Address of your Fleeting Notes server.",
				build: (setting) => {
					setting.addText((t) =>
						t
							.setPlaceholder(DEFAULT_SETTINGS.serverUrl)
							.setValue(s.serverUrl)
							.onChange(async (v) => {
								s.serverUrl = v.trim() || DEFAULT_SETTINGS.serverUrl;
								await save();
							}),
					);
				},
			},
			{
				name: "Connection key",
				desc:
					"Create one in the Fleeting Notes app: Settings → Obsidian → Generate connection key. It looks like fnk_….…; the part " +
					"after the dot is your encryption key and stays on this device (it is never sent to the server).",
				aliases: ["token", "encryption key"],
				build: (setting) => {
					const keyHint = setting.descEl.createDiv({ cls: "fleeting-notes-test-result" });
					const showKeyHint = (v: string) => {
						const p = parseConnectionKey(v);
						keyHint.removeClass("is-ok", "is-error");
						keyHint.setText(
							p.ok || p.reason === "empty" ? "" : p.reason === "old" ? OLD_KEY_MESSAGE : INVALID_KEY_MESSAGE,
						);
						if (!p.ok && p.reason !== "empty") keyHint.addClass("is-error");
					};
					showKeyHint(s.connectionKey);
					setting.addText((t) => {
						t.inputEl.type = "password";
						t.inputEl.autocomplete = "off";
						t.setPlaceholder("fnk_….…")
							.setValue(s.connectionKey)
							.onChange(async (v) => {
								s.connectionKey = v.trim();
								showKeyHint(s.connectionKey);
								await save();
							});
					});
				},
			},
			{
				name: "Test connection",
				desc: "Checks the server URL, the connection key and that the encryption key matches your account.",
				build: (setting) => {
					const resultEl = setting.descEl.createDiv({ cls: "fleeting-notes-test-result" });
					setting.addButton((b) =>
						b.setButtonText("Test").onClick(async () => {
							resultEl.removeClass("is-ok", "is-error");
							resultEl.setText("Testing…");
							const r = await testConnection(s.serverUrl, s.connectionKey, describeError);
							resultEl.setText(r.message);
							resultEl.addClass(r.ok ? "is-ok" : "is-error");
						}),
					);
				},
			},
			{
				name: "Notes folder",
				desc: "Where fleeting notes are written. Created on the next sync if it doesn't exist.",
				build: (setting) => {
					setting.addText((t) =>
						attachFolderSuggest(this.app, t)
							.setPlaceholder(DEFAULT_SETTINGS.folder)
							.setValue(s.folder)
							.onChange(async (v) => {
								s.folder = cleanFolder(v) || DEFAULT_SETTINGS.folder;
								await save();
							}),
					);
				},
			},
			{
				name: "Attachments folder",
				desc:
					"Where audio of voice notes and photos are stored. Leave empty to use Obsidian's own attachment location " +
					"(Settings → Files and links). If you fill in a folder, it is created on the next sync if it doesn't exist.",
				aliases: ["audio", "photos", "images"],
				build: (setting) => {
					setting.addText((t) =>
						attachFolderSuggest(this.app, t)
							.setPlaceholder("Obsidian's attachment location")
							.setValue(s.attachmentsFolder)
							.onChange(async (v) => {
								s.attachmentsFolder = cleanFolder(v);
								await save();
							}),
					);
				},
			},
			{
				name: "File names",
				desc: "Name new note files after the title, or prefix them with the creation date.",
				build: (setting) => {
					setting.addDropdown((d) =>
						d
							.addOption("title", "Title")
							.addOption("date-title", "Date + title (2026-11-29 Title)")
							.setValue(s.filenameFormat)
							.onChange(async (v) => {
								s.filenameFormat = v === "date-title" ? "date-title" : "title";
								await save();
							}),
					);
				},
			},
			{
				name: "Extra tags",
				desc: "Comma-separated tags added to every fleeting note (besides the template's tags).",
				build: (setting) => {
					setting.addText((t) =>
						t
							.setPlaceholder("inbox, capture")
							.setValue(s.extraTags)
							.onChange(async (v) => {
								s.extraTags = v;
								await save();
							}),
					);
				},
			},
			{
				name: "Note template",
				desc:
					"Frontmatter + body of new notes. Placeholders: ${id} ${title} ${type} ${mode} ${pinned} " +
					"${created} ${updated} ${fn_updated} ${day} ${audio} ${image} ${content}. In the frontmatter they are " +
					"quoted automatically. fn_id/fn_type/fn_mode/fn_pinned/fn_updated/updated are always written. " +
					"Changing this only affects notes written afterwards.",
				aliases: ["frontmatter", "placeholders"],
				build: (setting) => {
					setting.settingEl.addClass("fleeting-notes-template-setting");
					let area: TextAreaComponent | null = null;
					setting.addTextArea((t) => {
						area = t;
						t.inputEl.rows = 16;
						t.inputEl.addClass("fleeting-notes-template");
						t.setValue(s.template).onChange(async (v) => {
							s.template = v;
							await save();
						});
					});
					setting.addExtraButton((b) =>
						b
							.setIcon("rotate-ccw")
							.setTooltip("Reset to default")
							.onClick(async () => {
								s.template = DEFAULT_TEMPLATE;
								await save();
								area?.setValue(DEFAULT_TEMPLATE);
							}),
					);
				},
			},
			{
				name: "Auto-sync interval (seconds)",
				desc: "How often to check for new notes while Obsidian is open. 0 turns automatic syncing off.",
				build: (setting) => {
					setting.addText((t) => {
						t.inputEl.type = "number";
						t.inputEl.min = "0";
						t.setValue(String(s.intervalSeconds)).onChange(async (v) => {
							const n = Number(v);
							s.intervalSeconds = Number.isFinite(n) && n >= 0 ? n : DEFAULT_SETTINGS.intervalSeconds;
							await save();
							this.plugin.restartInterval();
						});
					});
				},
			},
			{
				name: "Sync on startup",
				desc: "Sync once when Obsidian starts.",
				build: (setting) => {
					setting.addToggle((t) =>
						t.setValue(s.syncOnStartup).onChange(async (v) => {
							s.syncOnStartup = v;
							await save();
						}),
					);
				},
			},
			{
				name: "Sync now",
				desc: "Fetch new notes and send local changes right away.",
				build: (setting) => {
					setting.addButton((b) =>
						b
							.setButtonText("Sync")
							.setCta()
							.onClick(() => void this.plugin.sync(true)),
					);
				},
			},
		];
	}
}

function renderRow(setting: Setting, row: SettingRow): void {
	setting.setName(row.name).setDesc(row.desc);
	row.build?.(setting);
}

function cleanFolder(v: string): string {
	return v.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

export function describeError(e: unknown): string {
	if (e instanceof KeyMismatchError) return KEY_MISMATCH_MESSAGE;
	if (e instanceof ApiError) {
		if (e.status === 401)
			return "Connection key invalid (it may have been removed). Make a new one in the Fleeting Notes app (Settings → Obsidian).";
		if (e.status === 402)
			return (
				"Subscription needed: your Fleeting Notes account has no access to sync right now (receiving and " +
				"sending notes in Obsidian is never counted against the free plan). Nothing is lost; the plugin tries again later."
			);
		if (e.status === 409) return KEY_MISMATCH_MESSAGE;
		if (e.status === 507)
			return "The server can't take more notes right now (too much waiting to be delivered). Nothing is lost; the plugin tries again later.";
		if (e.status === 429) return "Too many requests, try again later";
		return `Server error ${e.status}: ${e.message}`;
	}
	if (e instanceof NetworkError) return `Could not reach the server (${e.message})`;
	return e instanceof Error ? e.message : String(e);
}

/** All folder paths, from walking the folder tree (files are never enumerated). */
function allFolders(app: App): string[] {
	const out: string[] = [];
	const walk = (folder: TFolder) => {
		for (const child of folder.children) {
			if (child instanceof TFolder) {
				out.push(child.path);
				walk(child);
			}
		}
	};
	walk(app.vault.getRoot());
	return out.sort((a, b) => a.localeCompare(b));
}

/** Folder type-ahead. */
class FolderSuggest extends AbstractInputSuggest<string> {
	constructor(
		app: App,
		private inputEl: HTMLInputElement,
	) {
		super(app, inputEl);
	}
	getSuggestions(query: string): string[] {
		const q = query.toLowerCase();
		return allFolders(this.app)
			.filter((p) => p.toLowerCase().includes(q))
			.slice(0, 100);
	}
	renderSuggestion(value: string, el: HTMLElement): void {
		el.setText(value);
	}
	selectSuggestion(value: string): void {
		this.inputEl.value = value;
		this.inputEl.dispatchEvent(new Event("input"));
		this.close();
	}
}

function attachFolderSuggest(app: App, text: TextComponent): TextComponent {
	new FolderSuggest(app, text.inputEl);
	return text;
}
