import * as obsidian from "obsidian";
import { App, PluginSettingTab, Setting, TFolder, TextComponent } from "obsidian";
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
	folder: "Notes/Fleeting notes",
	attachmentsFolder: "System/Attachments/Fleeting",
	intervalSeconds: 30,
	syncOnStartup: true,
	filenameFormat: "title",
	template: DEFAULT_TEMPLATE,
	extraTags: "",
};

export class FleetingSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: FleetingNotesPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;

		containerEl.createEl("p", {
			cls: "fleeting-notes-intro",
			text:
				"Notes are end-to-end encrypted on your devices. The server only passes encrypted messages on " +
				"(held in memory until they are delivered) and never stores or sees your notes. A Fleeting Notes " +
				"account is needed.",
		});

		new Setting(containerEl)
			.setName("Server URL")
			.setDesc("Address of your Fleeting Notes server.")
			.addText((t) =>
				t
					.setPlaceholder(DEFAULT_SETTINGS.serverUrl)
					.setValue(s.serverUrl)
					.onChange(async (v) => {
						s.serverUrl = v.trim() || DEFAULT_SETTINGS.serverUrl;
						await this.plugin.saveSettings();
					}),
			);

		const keySetting = new Setting(containerEl)
			.setName("Connection key")
			.setDesc(
				"Create one in the Fleeting Notes app: Settings → Obsidian → Generate connection key. It looks like fnk_….…; the part " +
					"after the dot is your encryption key and stays on this device (it is never sent to the server).",
			);
		const keyHint = keySetting.descEl.createDiv({ cls: "fleeting-notes-test-result" });
		const showKeyHint = (v: string) => {
			const p = parseConnectionKey(v);
			keyHint.removeClass("is-ok", "is-error");
			keyHint.setText(p.ok || p.reason === "empty" ? "" : p.reason === "old" ? OLD_KEY_MESSAGE : INVALID_KEY_MESSAGE);
			if (!p.ok && p.reason !== "empty") keyHint.addClass("is-error");
		};
		showKeyHint(s.connectionKey);
		keySetting.addText((t) => {
			t.inputEl.type = "password";
			t.inputEl.autocomplete = "off";
			t.setPlaceholder("fnk_….…")
				.setValue(s.connectionKey)
				.onChange(async (v) => {
					s.connectionKey = v.trim();
					showKeyHint(s.connectionKey);
					await this.plugin.saveSettings();
				});
		});

		const test = new Setting(containerEl)
			.setName("Test connection")
			.setDesc("Checks the server URL, the connection key and that the encryption key matches your account.");
		const resultEl = test.descEl.createDiv({ cls: "fleeting-notes-test-result" });
		test.addButton((b) =>
			b.setButtonText("Test").onClick(async () => {
				resultEl.removeClass("is-ok", "is-error");
				resultEl.setText("Testing…");
				const r = await testConnection(s.serverUrl, s.connectionKey, describeError);
				resultEl.setText(r.message);
				resultEl.addClass(r.ok ? "is-ok" : "is-error");
			}),
		);

		new Setting(containerEl)
			.setName("Notes folder")
			.setDesc("Where fleeting notes are written. Created on the next sync if it doesn't exist.")
			.addText((t) =>
				attachFolderSuggest(this.app, t)
					.setPlaceholder(DEFAULT_SETTINGS.folder)
					.setValue(s.folder)
					.onChange(async (v) => {
						s.folder = cleanFolder(v) || DEFAULT_SETTINGS.folder;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Attachments folder")
			.setDesc("Where audio of voice notes is stored. Created on the next sync if it doesn't exist.")
			.addText((t) =>
				attachFolderSuggest(this.app, t)
					.setPlaceholder(DEFAULT_SETTINGS.attachmentsFolder)
					.setValue(s.attachmentsFolder)
					.onChange(async (v) => {
						s.attachmentsFolder = cleanFolder(v) || DEFAULT_SETTINGS.attachmentsFolder;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("File names")
			.setDesc("Name new note files after the title, or prefix them with the creation date.")
			.addDropdown((d) =>
				d
					.addOption("title", "Title")
					.addOption("date-title", "Date + title (2026-11-29 Title)")
					.setValue(s.filenameFormat)
					.onChange(async (v) => {
						s.filenameFormat = v as FilenameFormat;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Extra tags")
			.setDesc("Comma-separated tags added to every fleeting note (besides the template's tags).")
			.addText((t) =>
				t
					.setPlaceholder("inbox, capture")
					.setValue(s.extraTags)
					.onChange(async (v) => {
						s.extraTags = v;
						await this.plugin.saveSettings();
					}),
			);

		const tpl = new Setting(containerEl)
			.setName("Note template")
			.setDesc(
				"Frontmatter + body of new notes. Placeholders: ${id} ${title} ${type} ${mode} ${pinned} " +
					"${created} ${updated} ${fn_updated} ${day} ${audio} ${content}. In the frontmatter they are " +
					"quoted automatically. fn_id/fn_type/fn_mode/fn_pinned/fn_updated/updated are always written. " +
					"Changing this only affects notes written afterwards.",
			);
		tpl.settingEl.addClass("fleeting-notes-template-setting");
		tpl.addTextArea((t) => {
			t.inputEl.rows = 16;
			t.inputEl.addClass("fleeting-notes-template");
			t.setValue(s.template).onChange(async (v) => {
				s.template = v;
				await this.plugin.saveSettings();
			});
		});
		tpl.addExtraButton((b) =>
			b
				.setIcon("rotate-ccw")
				.setTooltip("Reset to default")
				.onClick(async () => {
					s.template = DEFAULT_TEMPLATE;
					await this.plugin.saveSettings();
					this.display();
				}),
		);

		new Setting(containerEl)
			.setName("Auto-sync interval (seconds)")
			.setDesc("How often to check for new notes while Obsidian is open. 0 turns automatic syncing off.")
			.addText((t) => {
				t.inputEl.type = "number";
				t.inputEl.min = "0";
				t.setValue(String(s.intervalSeconds)).onChange(async (v) => {
					const n = Number(v);
					s.intervalSeconds = Number.isFinite(n) && n >= 0 ? n : DEFAULT_SETTINGS.intervalSeconds;
					await this.plugin.saveSettings();
					this.plugin.restartInterval();
				});
			});

		new Setting(containerEl)
			.setName("Sync on startup")
			.setDesc("Sync once when Obsidian starts.")
			.addToggle((t) =>
				t.setValue(s.syncOnStartup).onChange(async (v) => {
					s.syncOnStartup = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl).setName("Sync now").addButton((b) =>
			b
				.setButtonText("Sync")
				.setCta()
				.onClick(() => this.plugin.sync(true)),
		);
	}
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
			return "Subscription needed to sync. Nothing is lost; the plugin tries again later.";
		if (e.status === 409) return KEY_MISMATCH_MESSAGE;
		if (e.status === 507)
			return "The server can't take more notes right now (too much waiting to be delivered). Nothing is lost; the plugin tries again later.";
		if (e.status === 429) return "Too many requests, try again later";
		return `Server error ${e.status}: ${e.message}`;
	}
	if (e instanceof NetworkError) return `Could not reach the server (${e.message})`;
	return e instanceof Error ? e.message : String(e);
}

function allFolders(app: App): string[] {
	return app.vault
		.getAllLoadedFiles()
		.filter((f): f is TFolder => f instanceof TFolder && f.path !== "/")
		.map((f) => f.path)
		.sort((a, b) => a.localeCompare(b));
}

/**
 * Folder type-ahead. Uses AbstractInputSuggest where the app has it (1.4.10+);
 * on older versions falls back to a native <datalist>.
 */
function attachFolderSuggest(app: App, text: TextComponent): TextComponent {
	const Base = (obsidian as unknown as { AbstractInputSuggest?: typeof obsidian.AbstractInputSuggest })
		.AbstractInputSuggest;
	if (typeof Base === "function") {
		class FolderSuggest extends Base<string> {
			constructor(private inputEl: HTMLInputElement) {
				super(app, inputEl);
			}
			getSuggestions(query: string): string[] {
				const q = query.toLowerCase();
				return allFolders(app)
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
		new FolderSuggest(text.inputEl);
	} else {
		const id = `fleeting-folders-${Math.random().toString(36).slice(2)}`;
		const list = text.inputEl.parentElement?.createEl("datalist", { attr: { id } });
		if (list) {
			for (const p of allFolders(app)) list.createEl("option", { attr: { value: p } });
			text.inputEl.setAttr("list", id);
		}
	}
	return text;
}
