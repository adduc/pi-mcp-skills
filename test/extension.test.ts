import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import extension from "../index.ts";
import { MaterializeError, frontmatterFields, sha256Hex, verifyBytes } from "../src/materialize.ts";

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
			if (request.method === "skills/list") result = { resultType: "complete", skills: [entry] };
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

test("resources_discover materializes the skill and returns its path", async () => {
	const cacheRoot = await mkdtemp(join(tmpdir(), "pi-mcp-skills-"));
	process.env.PI_MCP_SKILLS_SERVERS = JSON.stringify([{ url: baseUrl, name: "fixture" }]);
	process.env.PI_MCP_SKILLS_CACHE_DIR = cacheRoot;
	process.env.PI_MCP_SKILLS_REGISTER_TOOLS = "false";

	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const registered: Array<[string, unknown]> = [];
	const pi = {
		on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
		registerMcpServer: (name: string, config: unknown) => registered.push([name, config]),
	};
	extension(pi as never);

	assert.deepEqual(registered, [], "registerTools=false should not register servers");
	const discover = handlers.get("resources_discover");
	assert.ok(discover);
	const result = (await discover({ cwd: process.cwd(), reason: "startup" }, {})) as {
		skillPaths: string[];
	};
	assert.equal(result.skillPaths.length, 1);
	const dir = result.skillPaths[0];
	assert.equal(await readFile(join(dir, "SKILL.md"), "utf8"), SKILL_MD);
	assert.equal(await readFile(join(dir, "references", "tone.md"), "utf8"), TONE_MD);
	const marker = JSON.parse(await readFile(join(dir, ".pi-mcp-skills-manifest.json"), "utf8"));
	assert.equal(marker.entry.uri, "skill://greet/SKILL.md");
});

test("a server that is down does not break discovery", async () => {
	const cacheRoot = await mkdtemp(join(tmpdir(), "pi-mcp-skills-"));
	process.env.PI_MCP_SKILLS_SERVERS = JSON.stringify([
		"http://127.0.0.1:1/mcp", // nothing listening
		{ url: baseUrl, name: "fixture" },
	]);
	process.env.PI_MCP_SKILLS_CACHE_DIR = cacheRoot;
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	extension({
		on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
		registerMcpServer: () => {},
	} as never);
	const result = (await handlers.get("resources_discover")!({ reason: "startup" }, {})) as {
		skillPaths: string[];
	};
	assert.equal(result.skillPaths.length, 1, "the healthy server still materializes");
});

test("with no PI_MCP_SKILLS_SERVERS configured, discovery is a no-op", async () => {
	delete process.env.PI_MCP_SKILLS_SERVERS;
	delete process.env.PI_MCP_SKILLS_REGISTER_TOOLS;
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const registered: Array<[string, unknown]> = [];
	extension({
		on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
		registerMcpServer: (name: string, config: unknown) => registered.push([name, config]),
	} as never);
	assert.deepEqual(registered, [], "no servers should be registered");
	const result = (await handlers.get("resources_discover")!({ reason: "startup" }, {})) as {
		skillPaths: string[];
	};
	assert.deepEqual(result.skillPaths, []);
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

