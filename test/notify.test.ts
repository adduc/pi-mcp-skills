import assert from "node:assert/strict";
import { test } from "node:test";
import { makeNotifier, noopNotify } from "../src/notify.ts";

test("makeNotifier forwards to ctx.ui.notify when hasUI", () => {
	const calls: unknown[][] = [];
	const notify = makeNotifier({
		hasUI: true,
		ui: { notify: (...args: unknown[]) => calls.push(args) },
	});
	notify("hello");
	notify("careful", "warning");
	assert.deepEqual(calls, [
		["[pi-mcp-skills] hello", "info"],
		["[pi-mcp-skills] careful", "warning"],
	]);
});

test("makeNotifier is a no-op without UI", () => {
	const notify = makeNotifier({
		hasUI: false,
		ui: {
			notify: () => {
				throw new Error("must not be called");
			},
		},
	});
	assert.doesNotThrow(() => notify("hidden"));
	assert.equal(noopNotify, noopNotify);
});

test("makeNotifier swallows notify failures", () => {
	const notify = makeNotifier({
		hasUI: true,
		ui: {
			notify: () => {
				throw new Error("ui unavailable");
			},
		},
	});
	assert.doesNotThrow(() => notify("boom"));
});