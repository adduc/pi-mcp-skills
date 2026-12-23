# pi-mcp-skills

A Pi extension that fetches Agent Skills from MCP servers using the
Skills extension (SEP-2640), materializes them locally, and hands Pi the
paths via `resources_discover`. Pi then discovers them like any filesystem
skill: advertised by name and description, loaded on demand, invocable as
`/skill:<name>`.

Pi's built-in MCP support exposes tools and resources but not
`io.modelcontextprotocol/skills`, so this extension speaks JSON-RPC
directly over Streamable HTTP instead of going through Pi's MCP client.

## How it works

1. On `resources_discover` (startup and `/reload`), for each configured
   server it calls `server/discover` first and only proceeds when the
   result declares revision `2026-07-28`, the `resources` capability, and
   the `io.modelcontextprotocol/skills` extension (as the SEP-2640 spec
   and Claude Code do). Servers that fail `server/discover` or do not
   declare the extension are skipped without a `skills/list` call. For
   declaring servers it calls `skills/list` and, for every entry,
   `resources/read` for each manifest file.
2. Every file is verified against the manifest's byte size and `sha256:`
   digest, and the `SKILL.md` frontmatter `name`/`description` are compared
   with the entry, before anything is written. Files are written via a
   `.tmp` sibling then renamed, with `.pi-mcp-skills-manifest.json` written
   last as a commit marker. A skill that fails verification is skipped; a
   server that is down is skipped without breaking the others.
3. Skills land in the cache (default `~/.cache/pi-mcp-skills/<sha256 of
   URL>/<skill path>/`) and their directories are returned as `skillPaths`.
   On each run, cache directories for servers no longer present in
   `mcp.json` are pruned, so removed servers' skills stop being served
   from stale cache files.

## Requirements

Servers must speak the stateless MCP `2026-07-28` revision over
Streamable HTTP with plain-JSON responses (the `hello-skills-mcp` sample
does). The client sends `_meta` plus the `MCP-Protocol-Version`,
`Mcp-Method`, and `Mcp-Name` headers.

## Configure

No separate server list is needed: the extension queries the HTTP MCP
servers already configured in Pi's `mcp.json` (`~/.pi/agent/mcp.json`,
plus `.pi/mcp.json` in trusted projects). Add a server there with `pi mcp
add --url ...` (or edit the file) and its skills are fetched on the next
startup/`/reload`. stdio servers are ignored, as are servers using
`oauth`/`auth` (Pi manages those tokens itself). Header values support
`${VAR}` and `!command`, as in Pi.

```sh
PI_MCP_SKILLS_CACHE_DIR=/tmp/skills-cache pi -e ./index.ts
```

Diagnostic logging is off by default (Pi has no silent logger for
extensions, so `console.*` would show in the TUI). Set
`PI_MCP_SKILLS_DEBUG=1` to print materialize/skip diagnostics to stderr.

Or install it as a Pi package (`pi install` from this directory / git
source) so it loads on every session.

## Test

```sh
npm test   # node --test; fixture MCP server, no Rust server needed
```

The tests assert the required headers, digest/size verification, and
that a down server doesn't block the healthy one.
