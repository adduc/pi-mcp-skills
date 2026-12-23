/**
 * Materialize a skill manifest onto disk, verifying integrity first.
 *
 * A skill is written only after every file in its manifest has been read
 * from the server and checked against the manifest's byte size and
 * SHA-256 digest (SEP-2640 host requirements), and the SKILL.md
 * frontmatter's `name`/`description` have been compared with the entry.
 * Files are written via a `.tmp` sibling then renamed, with
 * `.pi-mcp-skills-manifest.json` written last as the commit marker.
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SkillClient, SkillEntry } from "./client.ts";
import { noopNotify, type NotifyFn } from "./notify.ts";

export class MaterializeError extends Error {}

/** Cache directory for one server, keyed by a hash of its URL. */
export function serverKey(url: string): string {
	return createHash("sha256").update(url).digest("hex").slice(0, 16);
}

/**
 * Delete per-server cache directories whose URL is no longer configured.
 * Only directories named like a `serverKey` (16 lowercase hex chars) are
 * touched, so unrelated files in the cache root are left alone. Servers
 * that are still configured but currently unreachable keep their cache.
 */
export async function pruneStaleCache(
	cacheRoot: string,
	configuredUrls: string[],
	notify: NotifyFn = noopNotify,
): Promise<void> {
	let entries;
	try {
		entries = await readdir(cacheRoot, { withFileTypes: true });
	} catch {
		return; // No cache yet.
	}
	const live = new Set(configuredUrls.map(serverKey));
	for (const entry of entries) {
		if (entry.isDirectory() && /^[0-9a-f]{16}$/.test(entry.name) && !live.has(entry.name)) {
			await rm(join(cacheRoot, entry.name), { recursive: true, force: true });
			notify(`pruned stale cache for removed server: ${entry.name}`);
		}
	}
}

/** Local directory for a skill entry: `<root>/<serverKey>/<path of SKILL.md's parent>`. */
export function skillDir(cacheRoot: string, serverUrl: string, entry: SkillEntry): string {
	const segments = skillSegments(entry.uri);
	return join(cacheRoot, serverKey(serverUrl), ...segments);
}

/**
 * Path segments of a `skill://` URI's parent directory, e.g.
 * `skill://greet/SKILL.md` -> `["greet"]`, `skill://team/reviews/SKILL.md`
 * -> `["team", "reviews"]`. Rejects non-skill schemes and traversal.
 */
export function skillSegments(uri: string): string[] {
	const match = /^skill:\/\/([^?#]+)$/.exec(uri);
	if (!match) throw new MaterializeError(`not a skill:// URI: ${uri}`);
	const parts = match[1].split("/").filter((part) => part !== "");
	if (parts.length < 2) throw new MaterializeError(`skill URI has no directory: ${uri}`);
	const dir = parts.slice(0, -1);
	for (const segment of dir) {
		if (segment === "." || segment === ".." || segment.includes("\\")) {
			throw new MaterializeError(`unsafe path segment "${segment}" in ${uri}`);
		}
	}
	return dir;
}

/** Relative path of a manifest file inside its skill directory. */
function relativePath(entry: SkillEntry, fileUri: string): string {
	const prefix = `${entry.uri.slice(0, entry.uri.lastIndexOf("/"))}/`;
	if (!fileUri.startsWith(prefix)) {
		throw new MaterializeError(`file ${fileUri} is outside skill ${entry.uri}`);
	}
	const rel = fileUri.slice(prefix.length);
	if (!rel || rel.split("/").some((part) => part === "" || part === "." || part === "..")) {
		throw new MaterializeError(`unsafe relative path in ${fileUri}`);
	}
	return rel;
}

export function sha256Hex(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Verify raw bytes against a manifest entry's size and digest. */
export function verifyBytes(
	uri: string,
	digest: string,
	size: number,
	bytes: Buffer,
): void {
	if (bytes.length !== size) {
		throw new MaterializeError(`${uri}: ${bytes.length} bytes, manifest says ${size}`);
	}
	if (digest !== `sha256:${sha256Hex(bytes)}`) {
		throw new MaterializeError(`${uri}: digest mismatch`);
	}
}

/** Extract `name` and `description` from the leading YAML frontmatter block. */
export function frontmatterFields(text: string): { name?: string; description?: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!match) return {};
	const field = (key: string): string | undefined => {
		const line = new RegExp(`^${key}:\\s*"?([^"\\n]+?)"?\\s*$`, "m").exec(match[1]);
		return line?.[1];
	};
	return { name: field("name"), description: field("description") };
}

/**
 * Fetch, verify, and write one skill. Returns the skill directory, or
 * throws `MaterializeError` (caller should skip the skill and continue).
 */
export async function materializeSkill(
	client: SkillClient,
	serverUrl: string,
	entry: SkillEntry,
	cacheRoot: string,
): Promise<string> {
	if (entry.resources === "dynamic") {
		throw new MaterializeError(`${entry.uri}: dynamic skills are not materialized`);
	}
	const manifest = entry.resources;
	const skillMd = manifest.find((file) => file.uri === entry.uri);
	if (!skillMd) {
		throw new MaterializeError(`${entry.uri}: manifest does not include SKILL.md`);
	}

	// Read and verify every file before writing anything.
	const files: Array<{ rel: string; bytes: Buffer }> = [];
	for (const file of manifest) {
		const bytes = await client.readResource(file.uri);
		verifyBytes(file.uri, file.digest, file.size, bytes);
		files.push({ rel: relativePath(entry, file.uri), bytes });
	}

	const skillMdBytes = files.find((file) => file.rel === "SKILL.md")?.bytes;
	if (!skillMdBytes) throw new MaterializeError(`${entry.uri}: SKILL.md not fetched`);
	const frontmatter = frontmatterFields(skillMdBytes.toString("utf8"));
	if (frontmatter.name !== entry.frontmatter.name) {
		throw new MaterializeError(
			`${entry.uri}: frontmatter name ${String(frontmatter.name)} != manifest ${String(entry.frontmatter.name)}`,
		);
	}
	if (frontmatter.description !== entry.frontmatter.description) {
		throw new MaterializeError(`${entry.uri}: frontmatter description != manifest`);
	}

	const dir = skillDir(cacheRoot, serverUrl, entry);
	for (const file of files) {
		const target = join(dir, file.rel);
		await mkdir(dirname(target), { recursive: true });
		const tmp = `${target}.tmp`;
		await writeFile(tmp, file.bytes);
		await rename(tmp, target);
	}
	// Commit marker, written last; records what was materialized and when.
	await writeFile(
		join(dir, ".pi-mcp-skills-manifest.json"),
		JSON.stringify({ server: serverUrl, entry }, null, 2),
	);
	return dir;
}