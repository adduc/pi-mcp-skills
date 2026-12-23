import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import extension from "../index.ts";
import { MaterializeError, frontmatterFields, pruneStaleCache, serverKey, sha256Hex, verifyBytes } from "../src/materialize.ts";

const SKILL_MD = `---
name: greet
description: Greet a person using this server's greet tool.
---

# Greet

Call the \`greet\` tool, then relay its output.
`;
const TONE_MD = "# Tone guide\n\n- friendly: warm, casual.\n- formal: reserved and polite.\n";

function manifestFor(files: Array<{ uri: string; text: string }>) {
	return files.map((file) => ({
		uri: file.uri,
		digest: `sha256:${sha256Hex(Buffer.from(file.text))}`,
		size: Buffer.byteLength(file.text),
	}));
}

let server: Server;
let baseUrl: string;

before(async () => {
	server = createServer(async (req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const request = JSON.parse(body);
			assert.equal(req.headers["mcp-protocol-version"], "2026-07-28");
			assert.equal(req.headers["mcp-method"], request.method);
			const entry = {
				uri: "skill://greet/SKILL.md",
				frontmatter: {
					name: "greet",
					description: "Greet a person using this server's greet tool.",
				},
				resources: manifestFor([
					{ uri: "skill://greet/SKILL.md", text: SKILL_MD },
					{ uri: "skill://greet/references/tone.md", text: TONE_MD },
				]),
			};
			let result: unknown;
			if (request.method === "server/discover") {
				result = {
					supportedVersions: ["2026-07-28"],
					capabilities: {
						resources: {},
						extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } },
					},
				};
			} else if (request.method === "skills/list") result = { resultType: "complete", skills: [entry] };
			else if (request.method === "skills/get") {
				assert.equal(request.params.uri, entry.uri);
				assert.equal(req.headers["mcp-name"], entry.uri);
				result = { resultType: "complete", skill: entry };
			} else if (request.method === "resources/read") {
				const text =
					request.params.uri === "skill://greet/SKILL.md"
						? SKILL_MD
						: request.params.uri === "skill://greet/references/tone.md"
							? TONE_MD
							: null;
				assert.ok(text, `unexpected URI ${request.params.uri}`);
				assert.equal(req.headers["mcp-name"], request.params.uri);
				result = {
					resultType: "complete",
					contents: [{ uri: request.params.uri, mimeType: "text/markdown", text }],
				};
			} else {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "unknown method" } }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
});

after(() => server.close());

async function writeMcpJson(dir: string, servers: Record<string, unknown>): Promise<void> {
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
}

function loadExtension() {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	extension({
		on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
	} as never);
	return handlers;
}

async function discover(handlers: Map<string, (...args: unknown[]) => unknown>, cwd: string, trusted = false) {
	const notifications: Array<{ message: string; type?: string }> = [];
	const result = (await handlers.get("resources_discover")!(
		{ cwd, reason: "startup" },
		{
			cwd,
			isProjectTrusted: () => trusted,
			hasUI: true,
			ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) },
		},
	)) as { skillPaths: string[] };
	return { ...result, notifications };
}

test("resources_discover materializes skills from the configured HTTP servers", async () => {
	const cacheRoot = await mkdtemp(join(tmpdir(), "pi-mcp-skills-"));
	const agentDir = await mkdtemp(join(tmpdir(), "pi-mcp-skills-agent-"));
	await writeMcpJson(agentDir, {
		fixture: { url: baseUrl },
		stdio: { command: "echo", args: [] },
		off: { url: baseUrl, enabled: false },
	});
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_MCP_SKILLS_CACHE_DIR = cacheRoot;

	const handlers = loadExtension();
	const result = await discover(handlers, process.cwd());
	assert.equal(result.skillPaths.length, 1);
	assert.ok(
		result.notifications.some(
			(n) => n.type === "info" && n.message.includes("1 of 1 MCP servers implement Skills; 1 skill loaded"),
		),
		`expected a summary info notification, got ${JSON.stringify(result.notifications)}`,
	);
	const dir = result.skillPaths[0];
	assert.equal(await readFile(join(dir, "SKILL.md"), "utf8"), SKILL_MD);
	assert.equal(await readFile(join(dir, "references", "tone.md"), "utf8"), TONE_MD);
	const marker = JSON.parse(await readFile(join(dir, ".pi-mcp-skills-manifest.json"), "utf8"));
	assert.equal(marker.entry.uri, "skill://greet/SKILL.md");
});

test("servers that do not declare the Skills extension are not probed with skills/list", async () => {
	// A server that answers skills/list but does not declare the extension
	// (or lacks resources) must be skipped after server/discover alone.
	const listCalls: string[] = [];
	const variants: Record<string, unknown> = {
		noExtension: {
			supportedVersions: ["2026-07-28"],
			capabilities: { resources: {}, tools: {} },
		},
		noResources: {
			supportedVersions: ["2026-07-28"],
			capabilities: { extensions: { "io.modelcontextprotocol/skills": {} } },
		},
	};
	const urls: Record<string, string> = {};
	const servers: Server[] = [];
	for (const [name, discovery] of Object.entries(variants)) {
		const srv = createServer(async (req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				const request = JSON.parse(body);
				if (request.method === "server/discover") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: discovery }));
				} else if (request.method === "skills/list") {
					listCalls.push(name);
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { resultType: "complete", skills: [] } }));
				} else {
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "unknown method" } }));
				}
			});
		});
		servers.push(srv);
		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
		urls[name] = `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`;
	}
	try {
		const cacheRoot = await mkdtemp(join(tmpdir(), "pi-mcp-skills-"));
		const agentDir = await mkdtemp(join(tmpdir(), "pi-mcp-skills-agent-"));
		await writeMcpJson(agentDir, {
			noExtension: { url: urls.noExtension },
			noResources: { url: urls.noResources },
		});
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.PI_MCP_SKILLS_CACHE_DIR = cacheRoot;
		const result = await discover(loadExtension(), process.cwd());
		assert.deepEqual(result.skillPaths, []);
		assert.deepEqual(listCalls, [], "skills/list must not be called without the declaration");
		assert.ok(
			!result.notifications.some((n) => n.message.includes("does not declare the Skills extension")),
			`expected no per-server info notification, got ${JSON.stringify(result.notifications)}`,
		);
		assert.ok(
			result.notifications.some(
				(n) => n.type === "info" && n.message.includes("0 of 2 MCP servers implement Skills; 0 skills loaded"),
			),
			`expected a summary info notification, got ${JSON.stringify(result.notifications)}`,
		);
	} finally {
		for (const srv of servers) srv.close();
	}
});

test("a server that is down does not break discovery", async () => {
	const cacheRoot = await mkdtemp(join(tmpdir(), "pi-mcp-skills-"));
	const agentDir = await mkdtemp(join(tmpdir(), "pi-mcp-skills-agent-"));
	await writeMcpJson(agentDir, {
		down: { url: "http://127.0.0.1:1/mcp" }, // nothing listening
		fixture: { url: baseUrl },
	});
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_MCP_SKILLS_CACHE_DIR = cacheRoot;
	const result = await discover(loadExtension(), process.cwd());
	assert.equal(result.skillPaths.length, 1, "the healthy server still materializes");
	assert.ok(
		result.notifications.some(
			(n) => n.type === "info" && n.message.includes("1 of 2 MCP servers implement Skills; 1 skill loaded"),
		),
		`expected a summary info notification, got ${JSON.stringify(result.notifications)}`,
	);
});

test("an unpinned discover failure is silent, a pinned one is a warning, and a skills/list failure is a warning", async () => {
	// e.g. an auth-gated server (HTTP 401) that this extension cannot
	// authenticate to: discover never succeeds, so no Skills can be
	// expected from it. A server that does declare Skills and then
	// fails skills/list is a genuine problem.
	const unauthenticatedHandler = (_req: unknown, res: { writeHead: (...args: unknown[]) => void; end: (body: string) => void }) => {
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "unauthorized" }));
	};
	const unauthenticated = createServer(unauthenticatedHandler);
	// Same 401, but pinned to the stateless revision in mcp.json: the user
	// opted into 2026-07-28, so the failure is unexpected and a warning.
	const pinnedUnauthenticated = createServer(unauthenticatedHandler);
	const brokenList = createServer(async (req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const request = JSON.parse(body);
			if (request.method === "server/discover") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({
					jsonrpc: "2.0", id: request.id,
					result: {
						supportedVersions: ["2026-07-28"],
						capabilities: { resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } },
					},
				}));
			} else {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "boom" }));
			}
		});
	});
	const urls: Record<string, string> = {};
	try {
		for (const [name, srv] of [["unauthenticated", unauthenticated], ["pinnedUnauthenticated", pinnedUnauthenticated], ["brokenList", brokenList]] as const) {
			await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
			urls[name] = `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`;
		}
		const cacheRoot = await mkdtemp(join(tmpdir(), "pi-mcp-skills-"));
		const agentDir = await mkdtemp(join(tmpdir(), "pi-mcp-skills-agent-"));
		await writeMcpJson(agentDir, {
			unauthenticated: { url: urls.unauthenticated },
			pinnedUnauthenticated: { url: urls.pinnedUnauthenticated, protocol: "2026-07-28" },
			brokenList: { url: urls.brokenList },
		});
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.PI_MCP_SKILLS_CACHE_DIR = cacheRoot;
		const result = await discover(loadExtension(), process.cwd());
		assert.deepEqual(result.skillPaths, []);
		assert.ok(
			!result.notifications.some((n) => n.message.includes(`${urls.unauthenticated}:`)),
			`expected no notification for the unpinned 401, got ${JSON.stringify(result.notifications)}`,
		);
		assert.ok(
			result.notifications.some(
				(n) => n.type === "warning" && n.message.includes(`${urls.pinnedUnauthenticated}:`) && n.message.includes("returned HTTP 401"),
			),
			`expected a warning notification for the pinned server's 401, got ${JSON.stringify(result.notifications)}`,
		);
		assert.ok(
			result.notifications.some(
				(n) => n.type === "info" && n.message.includes("1 of 3 MCP servers implement Skills; 0 skills loaded"),
			),
			`expected a summary info notification, got ${JSON.stringify(result.notifications)}`,
		);
		assert.ok(
			result.notifications.some(
				(n) => n.type === "warning" && n.message.includes(`${urls.brokenList}:`) && n.message.includes("returned HTTP 500"),
			),
			`expected a warning notification for the skills/list failure, got ${JSON.stringify(result.notifications)}`,
		);
	} finally {
		unauthenticated.close();
		pinnedUnauthenticated.close();
		brokenList.close();
	}
});

test("loadConfiguredServers carries the protocol pin through, dropping unrecognized values", async () => {
	const { loadConfiguredServers } = await import("../src/mcp-config.ts");
	const agentDir = await mkdtemp(join(tmpdir(), "pi-mcp-skills-agent-"));
	await writeMcpJson(agentDir, {
		pinned: { url: "http://pinned/mcp", protocol: "2026-07-28" },
		auto: { url: "http://auto/mcp", protocol: "auto" },
		unpinned: { url: "http://unpinned/mcp" },
		bogus: { url: "http://bogus/mcp", protocol: "2025-11-25" },
	});
	const { servers } = await loadConfiguredServers({ agentDir, cwd: process.cwd(), projectTrusted: false });
	const byName = Object.fromEntries(servers.map((server) => [server.name, server]));
	assert.equal(byName.pinned.protocol, "2026-07-28");
	assert.equal(byName.auto.protocol, "auto");
	assert.equal(byName.unpinned.protocol, undefined);
	assert.equal(byName.bogus.protocol, undefined);
});

test("project .pi/mcp.json is only read when the project is trusted", async () => {
	const cacheRoot = await mkdtemp(join(tmpdir(), "pi-mcp-skills-"));
	const agentDir = await mkdtemp(join(tmpdir(), "pi-mcp-skills-agent-"));
	const project = await mkdtemp(join(tmpdir(), "pi-mcp-skills-project-"));
	await writeMcpJson(join(project, ".pi"), { fixture: { url: baseUrl } });
	process.env.PI_CODING_AGENT_DIR = agentDir; // no global mcp.json
	process.env.PI_MCP_SKILLS_CACHE_DIR = cacheRoot;
	assert.deepEqual((await discover(loadExtension(), project)).skillPaths, []);
	assert.equal((await discover(loadExtension(), project, true)).skillPaths.length, 1);
});

test("${VAR} and !command header values are resolved like Pi resolves them", async () => {
	const { resolveHeaderValue } = await import("../src/mcp-config.ts");
	process.env.PI_MCP_SKILLS_TEST_TOKEN = "secret";
	assert.equal(await resolveHeaderValue("Bearer ${PI_MCP_SKILLS_TEST_TOKEN}"), "Bearer secret");
	assert.equal(await resolveHeaderValue("!printf 'from-command'"), "from-command");
	await assert.rejects(() => resolveHeaderValue("${PI_MCP_SKILLS_TEST_UNSET}"));
});

test("with no mcp.json configured, discovery is a no-op", async () => {
	process.env.PI_CODING_AGENT_DIR = await mkdtemp(join(tmpdir(), "pi-mcp-skills-agent-"));
	assert.deepEqual((await discover(loadExtension(), process.cwd())).skillPaths, []);
});

test("pruneStaleCache removes only unconfigured server-key directories", async () => {
	const cacheRoot = await mkdtemp(join(tmpdir(), "pi-mcp-skills-"));
	const live = join(cacheRoot, serverKey("http://live/mcp"));
	const stale = join(cacheRoot, serverKey("http://gone/mcp"));
	await mkdir(live, { recursive: true });
	await mkdir(stale, { recursive: true });
	await writeFile(join(cacheRoot, "notes.txt"), "keep me");
	await pruneStaleCache(cacheRoot, ["http://live/mcp"]);
	await assert.rejects(() => readFile(join(stale, "missing"), "utf8"));
	assert.equal(await readFile(join(cacheRoot, "notes.txt"), "utf8"), "keep me");
	assert.deepEqual((await readdir(cacheRoot)).sort(), [serverKey("http://live/mcp"), "notes.txt"].sort());
});

test("removing a server from mcp.json prunes its cached skills on the next discover", async () => {
	const cacheRoot = await mkdtemp(join(tmpdir(), "pi-mcp-skills-"));
	const agentDir = await mkdtemp(join(tmpdir(), "pi-mcp-skills-agent-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_MCP_SKILLS_CACHE_DIR = cacheRoot;
	await writeMcpJson(agentDir, { fixture: { url: baseUrl } });
	const handlers = loadExtension();
	assert.equal((await discover(handlers, process.cwd())).skillPaths.length, 1);
	await writeMcpJson(agentDir, {});
	assert.deepEqual((await discover(handlers, process.cwd())).skillPaths, []);
	await assert.rejects(() => readFile(join(cacheRoot, serverKey(baseUrl), "greet", "SKILL.md"), "utf8"));
});

test("verifyBytes and frontmatterFields reject bad manifests", async () => {
	const bytes = Buffer.from("hello");
	assert.doesNotThrow(() => verifyBytes("skill://x/SKILL.md", `sha256:${sha256Hex(bytes)}`, 5, bytes));
	assert.throws(
		() => verifyBytes("skill://x/SKILL.md", `sha256:${"0".repeat(64)}`, 5, bytes),
		MaterializeError,
	);
	assert.throws(() => verifyBytes("skill://x/SKILL.md", `sha256:${sha256Hex(bytes)}`, 6, bytes));
	assert.deepEqual(frontmatterFields(SKILL_MD), {
		name: "greet",
		description: "Greet a person using this server's greet tool.",
	});
	assert.deepEqual(frontmatterFields("# no frontmatter"), {});
});

