import { requestUrl, RequestUrlResponse } from "obsidian";

export type NoteType = "text" | "voice" | "bullet" | "photo";
export type NoteMode = "push" | "sync";

/** A note as it travels inside the ciphertext (docs/API.md "Note object"). */
export interface FleetingNote {
	id: string;
	title: string;
	type: NoteType;
	body: string;
	pinned: boolean;
	mode: NoteMode;
	createdAt: number;
	updatedAt: number;
	deleted: boolean;
	audioMime?: string;
	audioDuration?: number;
	audio?: string; // standard base64, voice notes only
	imageMime?: string;
	/** updatedAt of the version this edit was made on (lets a linked list merge item by item). */
	baseAt?: number;
	image?: string; // standard base64, photo notes only
}

/** Recipients of a message: every other endpoint, only Obsidian/HA connectors, or explicit endpoint ids. */
export type Recipients = "all" | "targets" | string[];

export interface OutMessage {
	to: Recipients;
	ref: string;
	kid: string;
	data: string;
}

export interface InMessage {
	id: string;
	from: string;
	fromKind: string;
	ref: string;
	kid: string;
	data: string;
	at: number;
}

export interface Peer {
	id: string;
	kind: string;
	label: string;
	lastSeenAt: number | null;
}

export interface WhoAmI {
	self: string;
	kind: string;
	label: string;
	email: string;
	kid: string | null;
}

export type MessageStatus = "pending" | "done" | "unknown";

/** HTTP-level error from the server (the request reached it). */
export class ApiError extends Error {
	constructor(public status: number, message: string) {
		super(message);
		this.name = "ApiError";
	}
}

/** The request never got an HTTP response (offline, DNS, TLS, timeout...). */
export class NetworkError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NetworkError";
	}
}

/**
 * Relay client. Only the bare `fnk_…` token is sent; the encryption key never is,
 * and bodies only ever carry ciphertext.
 */
export class FleetingApi {
	constructor(private baseUrl: string, private token: string) {}

	private url(path: string): string {
		return this.baseUrl.replace(/\/+$/, "") + path;
	}

	private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
		let res: RequestUrlResponse;
		try {
			res = await requestUrl({
				url: this.url(path),
				method,
				headers: {
					Authorization: `Bearer ${this.token}`,
					Accept: "application/json",
				},
				contentType: body !== undefined ? "application/json" : undefined,
				body: body !== undefined ? JSON.stringify(body) : undefined,
				throw: false,
			});
		} catch (e) {
			throw new NetworkError(e instanceof Error ? e.message : String(e));
		}
		if (res.status >= 400) {
			let msg = `HTTP ${res.status}`;
			try {
				const j: unknown = res.json;
				if (j && typeof j === "object" && "error" in j && typeof j.error === "string") msg = j.error;
			} catch {
				/* not JSON */
			}
			throw new ApiError(res.status, msg);
		}
		try {
			return res.json as T;
		} catch {
			throw new ApiError(res.status, "Invalid JSON from server");
		}
	}

	whoami(): Promise<WhoAmI> {
		return this.json("GET", "/api/relay/whoami");
	}

	peers(): Promise<{ self: string; peers: Peer[] }> {
		return this.json("GET", "/api/relay/peers");
	}

	send(messages: OutMessage[]): Promise<{ results: { id: string; recipients: number }[] }> {
		return this.json("POST", "/api/relay/send", { messages });
	}

	inbox(): Promise<{ messages: InMessage[]; more: boolean }> {
		return this.json("GET", "/api/relay/inbox");
	}

	ack(ids: string[]): Promise<{ ok: boolean }> {
		return this.json("POST", "/api/relay/ack", { ids });
	}

	status(ids: string[]): Promise<{ status: Record<string, MessageStatus> }> {
		return this.json("POST", "/api/relay/status", { ids });
	}
}
