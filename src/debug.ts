/**
 * Diagnostic logging for this extension.
 *
 * Pi has no silent logger for extensions: `console.*` and `ctx.ui.*` are
 * both visible in the TUI. So all diagnostics go through `debugLog`, which
 * is a no-op unless `PI_MCP_SKILLS_DEBUG=1` (or `true`) is set. The env
 * var is read on every call, so toggling it takes effect without a reload
 * of the module.
 */

export function debugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env.PI_MCP_SKILLS_DEBUG?.trim().toLowerCase();
	return value === "1" || value === "true";
}

export function debugLog(message: string): void {
	if (debugEnabled()) {
		console.error(`[pi-mcp-skills] ${message}`);
	}
}