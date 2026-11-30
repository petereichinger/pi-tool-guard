import assert from "node:assert/strict";
import test from "node:test";
import { compileStoredBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { invocation } from "./fixtures/bash-rules.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import type { PermissionRequestRunner } from "../extensions/tool-guard/permission-queue.ts";
import type { LoadedConfigState } from "../extensions/tool-guard/types.ts";

const config = { allowRules: [], denyRules: [] } as unknown as LoadedConfigState;

test("queued Bash permission requests recheck YOLO before rules and approval", async () => {
	let bypassed = false;
	let reloads = 0;
	const runPermissionRequest: PermissionRequestRunner = async (request) => {
		bypassed = true;
		return request();
	};
	const result = await confirmShell(
		{ cwd: process.cwd(), hasUI: false },
		"remove-pending-files",
		[],
		[compileStoredBashRule(invocation("remove-pending-files"), "session", "deny")],
		config,
		undefined,
		runPermissionRequest,
		async () => { reloads++; return config; },
		() => bypassed,
	);
	assert.equal(result, undefined);
	assert.equal(reloads, 0);
});

test("shell requests recheck YOLO after asynchronous config loading", async () => {
	let bypassed = false;
	const result = await confirmShell(
		{ cwd: process.cwd(), hasUI: false },
		"remove-pending-files",
		[],
		[],
		config,
		undefined,
		undefined,
		async () => { bypassed = true; return config; },
		() => bypassed,
	);
	assert.equal(result, undefined);
});
