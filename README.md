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
   server it calls `skills/list` and, for every entry, `resources/read`
   for each manifest file.
2. Every file is verified against the manifest's byte size and `sha256:`
   digest, and the `SKILL.md` frontmatter `name`/`description` are compared
   with the entry, before anything is written. Files are written via a
   `.tmp` sibling then renamed, with `.pi-mcp-skills-manifest.json` written
   last as a commit marker. A skill that fails verification is skipped; a
   server that is down is skipped without breaking the others.
3. Skills land in the cache (default `~/.cache/pi-mcp-skills/<sha256 of
   URL>/<skill path>/`) and their directories are returned as `skillPaths`.

It also registers each server with Pi (`pi.registerMcpServer`, protocol
`2026-07-28`, `direct` exposure) so the server's *tools* are available
alongside its skills -- unless `PI_MCP_SKILLS_REGISTER_TOOLS=false`. A
same-named entry in `mcp.json` takes precedence, as usual.

## Requirements

Servers must speak the stateless MCP `2026-07-28` revision over
Streamable HTTP with plain-JSON responses (the `hello-skills-mcp` sample
does). The client sends `_meta` plus the `MCP-Protocol-Version`,
`Mcp-Method`, and `Mcp-Name` headers.

## Configure

```sh
# Default: hello-skills-mcp at http://127.0.0.1:18080/mcp
pi -e ./index.ts

# Explicit servers (URL string, or { url, name?, headers?, description? })
PI_MCP_SKILLS_SERVERS='[{"url":"http://127.0.0.1:18080/mcp","name":"hello-skills"}]' pi -e ./index.ts
PI_MCP_SKILLS_CACHE_DIR=/tmp/skills-cache pi -e ./index.ts
```

Or install it as a Pi package (`pi install` from this directory / git
source) so it loads on every session.

## Test

```sh
npm test   # node --test; fixture MCP server, no Rust server needed
```

The tests assert the required headers, digest/size verification, and
that a down server doesn't block the healthy one.
