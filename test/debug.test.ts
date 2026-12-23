import assert from "node:assert/strict";
import { test } from "node:test";
import { debugEnabled, debugLog } from "../src/debug.ts";

test("debugEnabled only accepts 1 or true", () => {
	assert.equal(debugEnabled({}), false);
	assert.equal(debugEnabled({ PI_MCP_SKILLS_DEBUG: "1" }), true);
	assert.equal(debugEnabled({ PI_MCP_SKILLS_DEBUG: "true" }), true);
	assert.equal(debugEnabled({ PI_MCP_SKILLS_DEBUG: "TRUE" }), true);
	assert.equal(debugEnabled({ PI_MCP_SKILLS_DEBUG: " true " }), true);
	assert.equal(debugEnabled({ PI_MCP_SKILLS_DEBUG: "0" }), false);
	assert.equal(debugEnabled({ PI_MCP_SKILLS_DEBUG: "false" }), false);
	assert.equal(debugEnabled({ PI_MCP_SKILLS_DEBUG: "yes" }), false);
	assert.equal(debugEnabled({ PI_MCP_SKILLS_DEBUG: "" }), false);
});

test("debugLog stays silent unless PI_MCP_SKILLS_DEBUG is set", () => {
	const original = console.error;
	const calls: unknown[][] = [];
	console.error = (...args: unknown[]) => {
		calls.push(args);
	};
	try {
		delete process.env.PI_MCP_SKILLS_DEBUG;
		debugLog("hidden");
		assert.deepEqual(calls, []);

		process.env.PI_MCP_SKILLS_DEBUG = "1";
		debugLog("shown");
		assert.deepEqual(calls, [["[pi-mcp-skills] shown"]]);
	} finally {
		delete process.env.PI_MCP_SKILLS_DEBUG;
		console.error = original;
	}
});