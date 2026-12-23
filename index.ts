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
 * The servers queried are the HTTP MCP servers already configured for Pi
 * in `mcp.json` (`<agent-dir>/mcp.json`, plus `<cwd>/.pi/mcp.json` when
 * the project is trusted) — no separate server list is needed. The
 * extension-specific settings are:
 *   PI_MCP_SKILLS_CACHE_DIR     Default: ~/.cache/pi-mcp-skills
 *
 * Skipped servers and skills are reported via `ctx.ui.notify` (when
 * `ctx.hasUI`), not `console.error`, so diagnostics render through Pi
 * instead of over its UI.
 *
 * Servers must speak the stateless MCP 2026-07-28 revision over
 * Streamable HTTP with plain-JSON responses (hello-skills-mcp does).
 * A server that fails is skipped; other servers and Pi's own skills
 * still load. One info notification at the end of each run reports
 * how many servers implement Skills and how many skills were loaded.
 * Re-runs on every `resources_discover` (startup and /reload),
 * re-fetching fresh manifests.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SkillClient, supportsSkills } from "./src/client.ts";
import { makeNotifier } from "./src/notify.ts";
import { loadConfiguredServers } from "./src/mcp-config.ts";
import { MaterializeError, materializeSkill, pruneStaleCache } from "./src/materialize.ts";

export default function (pi: ExtensionAPI) {
	const cacheRoot =
		process.env.PI_MCP_SKILLS_CACHE_DIR ?? join(homedir(), ".cache", "pi-mcp-skills");

	pi.on("resources_discover", async (event, ctx) => {
		const notify = makeNotifier(ctx);
		const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
		const { servers, configuredUrls } = await loadConfiguredServers({
			agentDir,
			cwd: event.cwd ?? ctx.cwd,
			projectTrusted: typeof ctx?.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false,
			notify,
		});
		// Drop cached skills of servers removed from mcp.json, so a reload
		// does not leave them advertised from stale cache files.
		await pruneStaleCache(cacheRoot, configuredUrls, notify);
		const skillPaths: string[] = [];
		let skillsServers = 0;
		for (const server of servers) {
			const client = new SkillClient(server);
			let entries;
			// Gate on the server's declaration, as the SEP-2640 spec and
			// Claude Code do: only call skills/list after server/discover
			// declares the Skills extension (plus resources, on
			// revision 2026-07-28). A server that errors on discover or
			// doesn't declare the extension is skipped without probing.
			// A discover failure is usually silent: most configured
			// servers predate the 2026-07-28 revision or require auth
			// this extension does not supply (e.g. HTTP 401), so it
			// is the expected outcome for non-Skills servers, and
			// the end-of-load summary accounts for them. The one
			// exception is a server pinned to `"2026-07-28"` in
			// mcp.json: the user opted into the stateless revision,
			// so a failure there is unexpected and stays a warning.
			let discovery;
			try {
				discovery = await client.discover();
			} catch (error) {
				if (server.protocol === "2026-07-28") {
					notify(
						`${server.url}: skills discovery failed: ${(error as Error).message}`,
						"warning",
					);
				}
				continue;
			}
			if (!supportsSkills(discovery)) continue;
			skillsServers++;
			// The server declared the Skills extension, so a
			// skills/list failure is unexpected and stays a warning.
			try {
				entries = await client.listSkills();
			} catch (error) {
				notify(`${server.url}: skills discovery failed: ${(error as Error).message}`, "warning");
				continue;
			}
			for (const entry of entries) {
				try {
					const dir = await materializeSkill(client, server.url, entry, cacheRoot);
					skillPaths.push(dir);
				} catch (error) {
					const reason =
						error instanceof MaterializeError ? error.message : (error as Error).message;
					notify(`${server.url}: skipping ${entry.uri}: ${reason}`, "warning");
				}
			}
		}
		if (servers.length > 0) {
			notify(
				`${skillsServers} of ${servers.length} MCP servers implement Skills; ${skillPaths.length} skill${skillPaths.length === 1 ? "" : "s"} loaded`,
				"info",
			);
		}
		return { skillPaths };
	});
}