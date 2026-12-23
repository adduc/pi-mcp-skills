/**
 * Read the HTTP MCP servers Pi itself is configured with, from the same
 * `mcp.json` files Pi reads: `<agent-dir>/mcp.json` always, and
 * `<cwd>/.pi/mcp.json` when the project is trusted. A project entry with a
 * `url` (or `command`) replaces the user-level entry of the same name; a
 * project entry without either only overrides `enabled` on the user entry,
 * matching Pi's project-override rules.
 *
 * Only enabled HTTP servers are returned. stdio servers have no URL to
 * fetch skills from, and servers using `oauth`/`auth` are skipped: Pi
 * obtains their tokens itself, and this extension has no way to present
 * them. Header values are resolved like Pi resolves them: `${VAR}`
 * environment references, and `!command` values run through a shell.
 */

import { exec } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { noopNotify, type NotifyFn } from "./notify.ts";

const execAsync = promisify(exec);

export interface ConfiguredServer {
	name: string;
	url: string;
	headers?: Record<string, string>;
	/** Pi's `protocol` pin for this server, when set to a recognized value.
	 * A hint only: Pi speaks the stateless revision exclusively when it is
	 * `"2026-07-28"`, but that still does not prove the server declares
	 * the Skills extension, so `server/discover` is still required. */
	protocol?: "2026-07-28" | "auto";
}

type Entry = Record<string, unknown>;

async function readMcpServersFile(
	path: string,
	notify: NotifyFn = noopNotify,
): Promise<Map<string, Entry> | null> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return null; // No file: nothing configured at this level.
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		notify(`${path}: not valid JSON: ${(error as Error).message}`, "warning");
		return null;
	}
	const servers = (parsed as { mcpServers?: unknown })?.mcpServers;
	if (!servers || typeof servers !== "object" || Array.isArray(servers)) return new Map();
	const entries = new Map<string, Entry>();
	for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
		if (entry && typeof entry === "object" && !Array.isArray(entry)) {
			entries.set(name, entry as Entry);
		}
	}
	return entries;
}

function normalizeName(name: string): string {
	// Pi treats server names differing only in `-` and `_` as the same server.
	return name.toLowerCase().replace(/_/g, "-");
}

export async function resolveHeaderValue(value: string): Promise<string> {
	if (value.startsWith("!")) {
		try {
			const { stdout } = await execAsync(value.slice(1));
			return stdout.trim();
		} catch (error) {
			throw new Error(`failed to run header command: ${(error as Error).message}`);
		}
	}
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
		const resolved = process.env[name];
		if (resolved === undefined) throw new Error(`environment variable ${name} is not set`);
		return resolved;
	});
}

async function resolveHeaders(
	headers: unknown,
	serverName: string,
): Promise<Record<string, string> | undefined> {
	if (headers === undefined) return undefined;
	if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
		throw new Error(`server "${serverName}": headers must be an object`);
	}
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
		if (typeof value !== "string") throw new Error(`server "${serverName}": header "${key}" must be a string`);
		try {
			resolved[key] = await resolveHeaderValue(value);
		} catch (error) {
			throw new Error(`server "${serverName}" header "${key}": ${(error as Error).message}`);
		}
	}
	return resolved;
}

export async function loadConfiguredServers(options: {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
	notify?: NotifyFn;
}): Promise<{ servers: ConfiguredServer[]; configuredUrls: string[] }> {
	const notify = options.notify ?? noopNotify;
	const byName = new Map<string, { name: string; entry: Entry }>();
	const global = await readMcpServersFile(join(options.agentDir, "mcp.json"), notify);
	if (global) {
		for (const [name, entry] of global) byName.set(normalizeName(name), { name, entry });
	}
	if (options.projectTrusted) {
		const project = await readMcpServersFile(join(options.cwd, ".pi", "mcp.json"), notify);
		if (project) {
			for (const [name, entry] of project) {
				const key = normalizeName(name);
				if ("url" in entry || "command" in entry) {
					byName.set(key, { name, entry });
				} else if (typeof entry.enabled === "boolean" && byName.has(key)) {
					byName.get(key)!.entry = { ...byName.get(key)!.entry, enabled: entry.enabled };
				}
			}
		}
	}

	const servers: ConfiguredServer[] = [];
	// Every enabled HTTP server still configured, even one whose headers
	// fail to resolve or that uses oauth/auth. Used to prune cached skills
	// of servers that were actually removed, not merely unreachable.
	const configuredUrls: string[] = [];
	for (const { name, entry } of byName.values()) {
		if (entry.enabled === false || typeof entry.url !== "string" || "command" in entry) continue;
		configuredUrls.push(entry.url);
		if ("oauth" in entry || "auth" in entry) {
			notify(
				`skipping ${name}: oauth/auth servers need Pi-managed tokens; skills fetch only uses headers`,
				"warning",
			);
			continue;
		}
		try {
			const headers = await resolveHeaders(entry.headers, name);
			servers.push({
				name,
				url: entry.url,
				...(headers ? { headers } : {}),
				...(entry.protocol === "2026-07-28" || entry.protocol === "auto"
					? { protocol: entry.protocol }
					: {}),
			});
		} catch (error) {
			notify(`skipping ${name}: ${(error as Error).message}`, "warning");
		}
	}
	return { servers, configuredUrls };
}