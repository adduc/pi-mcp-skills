/**
 * pi-mcp-skills: serve Agent Skills from MCP servers in Pi.
 *
 * Pi's built-in MCP support exposes tools and resources but not the
 * SEP-2640 Skills extension, so this extension fetches `skills/list` and
 * `resources/read` directly over Streamable HTTP, verifies each file
 * against its manifest digest/size, materializes the skill under a local
 * cache directory, and hands Pi the paths via `resources_discover`.
 * Pi then discovers them like any other filesystem skill (`/skill:<name>`).
 *
 * Configuration (environment variables):
 *   PI_MCP_SKILLS_SERVERS       JSON array of server entries. Each entry is
 *                               a URL string or { url, name?, headers?,
 *                               description?, registerTools? }. Defaults to
 *                               hello-skills-mcp at http://127.0.0.1:18080/mcp.
 *   PI_MCP_SKILLS_CACHE_DIR     Cache root. Default: ~/.cache/pi-mcp-skills
 *   PI_MCP_SKILLS_REGISTER_TOOLS "false" to skip registering the servers'
 *                               tools with Pi (skills are still fetched).
 *
 * Servers must speak the stateless MCP 2026-07-28 revision over
 * Streamable HTTP with plain-JSON responses (hello-skills-mcp does).
 * A server that fails is skipped with a diagnostic; other servers and
 * Pi's own skills still load. Re-runs on every `resources_discover`
 * (startup and /reload), re-fetching fresh manifests.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SkillClient, type SkillClientOptions } from "./src/client.ts";
import { MaterializeError, materializeSkill } from "./src/materialize.ts";

interface ServerConfig extends SkillClientOptions {
	name?: string;
	description?: string;
	registerTools?: boolean;
}

function defaultServers(): ServerConfig[] {
	return [{ url: "http://127.0.0.1:18080/mcp", name: "hello-skills" }];
}

function parseServers(raw: string | undefined): ServerConfig[] {
	if (!raw) return defaultServers();
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		console.error(`[pi-mcp-skills] PI_MCP_SKILLS_SERVERS is not valid JSON: ${(error as Error).message}`);
		return defaultServers();
	}
	if (!Array.isArray(parsed) || parsed.length === 0) {
		console.error("[pi-mcp-skills] PI_MCP_SKILLS_SERVERS must be a non-empty JSON array");
		return defaultServers();
	}
	const servers: ServerConfig[] = [];
	for (const entry of parsed) {
		if (typeof entry === "string") servers.push({ url: entry });
		else if (entry && typeof entry === "object" && typeof (entry as ServerConfig).url === "string") {
			servers.push(entry as ServerConfig);
		} else {
			console.error(`[pi-mcp-skills] skipping invalid server entry: ${JSON.stringify(entry)}`);
		}
	}
	return servers.length ? servers : defaultServers();
}

function serverName(server: ServerConfig, index: number): string {
	if (server.name) return server.name;
	const host = new URL(server.url).hostname.replace(/[^a-zA-Z0-9_-]/g, "-") || "server";
	return index === 0 ? `mcp-skills-${host}` : `mcp-skills-${host}-${index}`;
}

export default function (pi: ExtensionAPI) {
	const servers = parseServers(process.env.PI_MCP_SKILLS_SERVERS);
	const cacheRoot =
		process.env.PI_MCP_SKILLS_CACHE_DIR ?? join(homedir(), ".cache", "pi-mcp-skills");
	const registerTools = process.env.PI_MCP_SKILLS_REGISTER_TOOLS !== "false";

	// Also expose the servers' tools through Pi's built-in MCP support.
	// (mcp.json entries with the same name take precedence, per Pi's rules.)
	if (registerTools) {
		servers.forEach((server, index) => {
			try {
				pi.registerMcpServer(serverName(server, index), {
					url: server.url,
					...(server.headers ? { headers: server.headers } : {}),
					protocol: "2026-07-28",
					exposure: "direct",
					description:
						server.description ?? "Skills and tools served over MCP (SEP-2640).",
				});
			} catch (error) {
				console.error(
					`[pi-mcp-skills] could not register ${server.url}: ${(error as Error).message}`,
				);
			}
		});
	}

	pi.on("resources_discover", async () => {
		const skillPaths: string[] = [];
		for (const server of servers) {
			const client = new SkillClient(server);
			let entries;
			try {
				entries = await client.listSkills();
			} catch (error) {
				console.error(`[pi-mcp-skills] ${server.url}: skills/list failed: ${(error as Error).message}`);
				continue;
			}
			for (const entry of entries) {
				try {
					const dir = await materializeSkill(client, server.url, entry, cacheRoot);
					skillPaths.push(dir);
					console.error(`[pi-mcp-skills] materialized ${entry.uri} -> ${dir}`);
				} catch (error) {
					const reason =
						error instanceof MaterializeError ? error.message : (error as Error).message;
					console.error(`[pi-mcp-skills] ${server.url}: skipping ${entry.uri}: ${reason}`);
				}
			}
		}
		return { skillPaths };
	});
}