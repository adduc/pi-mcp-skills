/**
 * Minimal stateless MCP 2026-07-28 client for the SEP-2640 Skills extension.
 *
 * Pi's built-in MCP support does not implement `skills/list`/`skills/get`,
 * so this extension talks JSON-RPC directly. Every request carries `_meta`
 * plus the `MCP-Protocol-Version` / `Mcp-Method` headers (and `Mcp-Name`
 * where the method takes a URI or tool name), matching the stateless
 * transport used by hello-skills-mcp. Responses may be plain JSON or an
 * SSE stream; both are handled.
 */

export interface SkillResource {
	uri: string;
	digest: string; // "sha256:<64 lowercase hex>"
	size: number;
}

export interface SkillEntry {
	uri: string; // URI of the skill's SKILL.md
	frontmatter: Record<string, unknown>;
	resources: SkillResource[] | "dynamic";
}

export interface ServerDiscovery {
	supportedVersions?: string[];
	capabilities?: {
		resources?: Record<string, unknown>;
		extensions?: Record<string, Record<string, unknown>>;
		[capability: string]: unknown;
	};
}

/**
 * Whether a `server/discover` result declares the Skills extension, the
 * way the SEP-2640 spec and Claude Code gate on it: the server must
 * support revision 2026-07-28 and declare both the `resources`
 * capability (skill files are served via `resources/read`) and the
 * `io.modelcontextprotocol/skills` extension. An empty extension object
 * counts; `directoryRead` is optional. Clients must not call
 * `skills/list`/`skills/get` before observing this declaration.
 */
export function supportsSkills(discovery: ServerDiscovery): boolean {
	if (!discovery.supportedVersions?.includes("2026-07-28")) return false;
	const capabilities = discovery.capabilities;
	if (!capabilities || typeof capabilities.resources !== "object" || capabilities.resources === null) {
		return false;
	}
	const extension = capabilities.extensions?.["io.modelcontextprotocol/skills"];
	return typeof extension === "object" && extension !== null;
}

export interface SkillClientOptions {
	url: string;
	headers?: Record<string, string>;
	/** Abort a single request after this many milliseconds. Default: 30_000. */
	timeoutMs?: number;
}

export class SkillClientError extends Error {}

export class SkillClient {
	readonly #url: string;
	readonly #headers: Record<string, string>;
	readonly #timeoutMs: number;
	#nextId = 1;

	constructor(options: SkillClientOptions) {
		this.#url = options.url;
		this.#headers = options.headers ?? {};
		this.#timeoutMs = options.timeoutMs ?? 30_000;
	}

	async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
		const id = this.#nextId++;
		const payload = {
			jsonrpc: "2.0",
			id,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientCapabilities": {
						extensions: { "io.modelcontextprotocol/skills": {} },
						resources: {},
						tools: {},
					},
				},
			},
		};

		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": method,
			...this.#headers,
		};
		// Mcp-Name carries the resource URI for resources/* and skills/get,
		// or the tool name for tools/call.
		const name = params.uri ?? params.name;
		if (typeof name === "string") headers["Mcp-Name"] = name;

		let response: Response;
		try {
			response = await fetch(this.#url, {
				method: "POST",
				headers,
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(this.#timeoutMs),
			});
		} catch (error) {
			throw new SkillClientError(
				`${method} request to ${this.#url} failed: ${(error as Error).message}`,
			);
		}
		if (!response.ok) {
			throw new SkillClientError(
				`${method} request to ${this.#url} returned HTTP ${response.status}`,
			);
		}

		const text = await response.text();
		const message = parseResponseBody(text);
		if (message.error) {
			throw new SkillClientError(
				`${method} failed: ${message.error.message} (${message.error.code})`,
			);
		}
		if (message.id !== id) {
			throw new SkillClientError(`${method} response id ${message.id} != request id ${id}`);
		}
		if (!("result" in message)) {
			throw new SkillClientError(`${method} response has no result`);
		}
		return message.result as T;
	}

	/** Fetch the server's `server/discover` result (capabilities + supported revisions). */
	async discover(): Promise<ServerDiscovery> {
		return this.request<ServerDiscovery>("server/discover");
	}

	async listSkills(): Promise<SkillEntry[]> {
		const result = await this.request<{ skills: SkillEntry[] }>("skills/list");
		return result.skills;
	}

	async getSkill(uri: string): Promise<SkillEntry> {
		const result = await this.request<{ skill: SkillEntry }>("skills/get", { uri });
		return result.skill;
	}

	/** Read one skill file. Returns the raw bytes (text or base64 blob). */
	async readResource(uri: string): Promise<Buffer> {
		const result = await this.request<{ contents: Array<Record<string, unknown>> }>(
			"resources/read",
			{ uri },
		);
		const content = result.contents?.[0];
		if (!content) throw new SkillClientError(`resources/read ${uri}: empty contents`);
		if (content.uri !== uri) {
			throw new SkillClientError(
				`resources/read returned ${String(content.uri)}, expected ${uri}`,
			);
		}
		if (typeof content.text === "string") return Buffer.from(content.text, "utf8");
		if (typeof content.blob === "string") return Buffer.from(content.blob, "base64");
		throw new SkillClientError(`resources/read ${uri}: no text or blob in contents`);
	}
}

interface JsonRpcMessage {
	id?: number;
	result?: unknown;
	error?: { code: number; message: string };
}

/** Accept either a bare JSON object or an SSE stream of `data:` JSON lines. */
export function parseResponseBody(text: string): JsonRpcMessage {
	const trimmed = text.trim();
	if (trimmed.startsWith("{")) {
		return JSON.parse(trimmed) as JsonRpcMessage;
	}
	for (const line of trimmed.split("\n")) {
		if (line.startsWith("data:")) {
			const data = line.slice("data:".length).trim();
			if (data && data !== "[DONE]") return JSON.parse(data) as JsonRpcMessage;
		}
	}
	throw new SkillClientError(`unrecognized response body: ${trimmed.slice(0, 200)}`);
}