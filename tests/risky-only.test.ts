import assert from "node:assert/strict";
import test from "node:test";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import type { BashRule, LoadedConfigState } from "../extensions/tool-guard/types.ts";

const config = { allowRules: [], denyRules: [] } as unknown as LoadedConfigState;
const ctx = { cwd: process.cwd(), hasUI: false };

function check(command: string, riskyOnly: boolean, denyRules: BashRule[] = [], shell: "bash" | "powershell" = "bash") {
	return confirmShell(ctx, shell, command, [], denyRules, config, undefined, undefined, undefined, undefined, undefined, () => riskyOnly);
}

test("risky-only allows unfamiliar Bash commands but not known risks or opaque shell calls", async () => {
	assert.equal((await check("some-project-tool check", false))?.block, true);
	assert.equal(await check("some-project-tool check", true), undefined);
	for (const command of [
		"some-project-tool check && rm output.txt",
		"some-project-tool check > output.txt",
		"bash -c 'some-project-tool check'",
		'"$TOOL" check',
	]) {
		assert.equal((await check(command, true))?.block, true, command);
	}
});

test("risky-only leaves explicit denies and PowerShell confirmation in force", async () => {
	const deny: BashRule = { source: "^some-project-tool", regex: /^some-project-tool/, scope: "session", list: "deny" };
	assert.match((await check("some-project-tool check", true, [deny]))?.reason ?? "", /denied by/);
	assert.match((await check("some-project-tool check; if true; then", true, [deny]))?.reason ?? "", /denied by/);
	assert.equal((await check("Get-ChildItem", true, [], "powershell"))?.block, true);
});
