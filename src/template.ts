import { normBody, splitFrontmatter, ymd } from "./util";

/**
 * Default note template: the plugin's own keys plus tags.
 * In the frontmatter part, placeholders are inserted YAML-safe (quoted when needed),
 * so don't wrap them in quotes yourself. fn_* keys are always (re)written by the
 * plugin, even if removed from the template.
 */
export const DEFAULT_TEMPLATE = `---
fn_id: \${id}
fn_type: \${type}
fn_mode: \${mode}
fn_pinned: \${pinned}
created: \${created}
updated: \${updated}
fn_updated: \${fn_updated}
tags:
  - fleeting
---
\${audio}
\${image}

\${content}
`;

export interface TemplateValues {
	id: string;
	title: string;
	type: string;
	mode: string;
	pinned: boolean;
	createdAt: number;
	updatedAt: number;
	audio: string; // embed markup ("![[file.webm]]") or ""
	image: string; // embed markup ("![[file.jpg]]") or ""
	content: string;
}

function placeholderMap(v: TemplateValues): Record<string, string> {
	return {
		id: v.id,
		title: v.title,
		type: v.type,
		mode: v.mode,
		pinned: String(!!v.pinned),
		created: new Date(v.createdAt || Date.now()).toISOString(),
		updated: new Date(v.updatedAt).toISOString(),
		fn_updated: String(v.updatedAt),
		day: ymd(v.createdAt || Date.now()),
		audio: v.audio,
		image: v.image,
		content: v.content,
	};
}

/** Quote a value for YAML unless it is obviously safe as a plain scalar. */
export function yamlScalar(s: string): string {
	if (s === "") return '""';
	if (/^[A-Za-z0-9_][A-Za-z0-9_ ./-]*$/.test(s) && !/\s$/.test(s)) return s;
	return JSON.stringify(s);
}

function fill(tpl: string, map: Record<string, string>, yaml: boolean): string {
	return tpl.replace(/\$\{(\w+)\}/g, (m, key: string) => {
		if (!(key in map)) return m;
		const val = map[key];
		if (!yaml) return val;
		// Booleans/numbers stay unquoted so YAML types them correctly.
		if (key === "pinned" || key === "fn_updated") return val;
		return yamlScalar(val);
	});
}

export interface RenderedTemplate {
	frontmatter: string | null; // filled YAML (without fences)
	body: string;
}

/**
 * Body part of the template, completed: without ${content} the content is appended; without
 * ${image} (templates saved before photo notes existed) the photo goes right after ${audio},
 * or else right before ${content}.
 */
function bodyTemplate(body: string): string {
	let t = body;
	if (!/\$\{content\}/.test(t)) t = t.replace(/\s*$/, "\n\n${content}\n");
	if (!/\$\{image\}/.test(t)) {
		if (/\$\{audio\}/.test(t)) t = t.replace("${audio}", "${audio}\n${image}");
		else t = t.replace("${content}", "${image}\n\n${content}");
	}
	return t;
}

/** Fill the template. If it has no ${content}, the content is appended. */
export function renderTemplate(template: string, v: TemplateValues): RenderedTemplate {
	const tpl = template && template.trim() ? template : DEFAULT_TEMPLATE;
	const map = placeholderMap(v);
	const split = splitFrontmatter(tpl.replace(/\r\n/g, "\n"));
	const bodyTpl = bodyTemplate(split.body);
	const body = tidy(fill(bodyTpl, map, false));
	return {
		frontmatter: split.frontmatter !== null ? fill(split.frontmatter, map, true) : null,
		body,
	};
}

/** Collapse runs of blank lines left by empty placeholders; trim the ends. */
function tidy(s: string): string {
	const t = s.replace(/\n{3,}/g, "\n\n").replace(/^\s*\n/, "").replace(/\s+$/, "");
	return t ? t + "\n" : "";
}

/**
 * Inverse of renderTemplate for the body: strip the template text around ${content}
 * so only the note's own content remains. Falls back to the whole body.
 */
export function extractContent(template: string, v: Omit<TemplateValues, "content">, fileBody: string): string {
	const tpl = template && template.trim() ? template : DEFAULT_TEMPLATE;
	const map = placeholderMap({ ...v, content: "\u0000CONTENT\u0000" });
	const bodyTpl = bodyTemplate(splitFrontmatter(tpl.replace(/\r\n/g, "\n")).body);
	const filled = tidy(fill(bodyTpl, map, false));
	const idx = filled.indexOf("\u0000CONTENT\u0000");
	const prefix = squash(filled.slice(0, idx));
	const suffix = squash(filled.slice(idx + "\u0000CONTENT\u0000".length));
	let body = fileBody.replace(/\r\n/g, "\n");
	const lead = body.match(/^\s*/)?.[0].length || 0;
	body = body.slice(lead);
	if (prefix) body = stripPrefix(body, prefix);
	if (suffix) body = stripSuffix(body, suffix);
	return normBody(body);
}

/** Whitespace-insensitive form used for matching template text. */
function squash(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

/** Length of the leading part of `body` matching squashed `prefix` (whitespace-insensitive), or -1. */
function matchLen(body: string, prefix: string): number {
	let i = 0;
	while (i < body.length && /\s/.test(body[i])) i++;
	for (let j = 0; j < prefix.length; j++) {
		if (prefix[j] === " ") {
			if (i >= body.length || !/\s/.test(body[i])) return -1;
			while (i < body.length && /\s/.test(body[i])) i++;
		} else {
			if (body[i] !== prefix[j]) return -1;
			i++;
		}
	}
	return i;
}

function reverse(s: string): string {
	return Array.from(s).reverse().join("");
}

function stripPrefix(body: string, prefix: string): string {
	const n = matchLen(body, prefix);
	return n < 0 ? body : body.slice(n);
}

function stripSuffix(body: string, suffix: string): string {
	const r = reverse(body);
	const n = matchLen(r, reverse(suffix));
	return n < 0 ? body : reverse(r.slice(n));
}

export function parseTags(s: string): string[] {
	return (s || "")
		.split(/[,\s]+/)
		.map((t) => t.replace(/^#/, "").trim())
		.filter(Boolean);
}
