import assert from "node:assert/strict";
import test from "node:test";
import { invocation } from "./fixtures/bash-rules.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { compileStoredBashRule } from "../extensions/tool-guard/rule-utils.ts";
import type { BashRule, LoadedConfigState } from "../extensions/tool-guard/types.ts";

const config = { allowRules: [], denyRules: [] } as unknown as LoadedConfigState;
const ctx = { cwd: process.cwd(), hasUI: false };

function check(command: string, allow: BashRule[] = [], deny: BashRule[] = []) {
	return confirmShell(ctx, command, allow, deny, config);
}

test("unmatched Bash commands require approval regardless of executable name", async () => {
	for (const command of [
		"some-project-tool check", "rm output.txt", "some-project-tool check > output.txt",
		"bash -c 'some-project-tool check'", '"$TOOL" check',
	]) {
		assert.match((await check(command))?.reason ?? "", /no UI/, command);
	}
});

test("normal mode applies explicit allows and gives denies precedence", async () => {
	const allow = [compileStoredBashRule(invocation("some-project-tool", "check"), "session", "allow")];
	const deny = [compileStoredBashRule(invocation("some-project-tool", "check"), "session", "deny")];
	assert.equal(await check("some-project-tool check", allow), undefined);
	assert.match((await check("some-project-tool check", allow, deny))?.reason ?? "", /denied by/);
	assert.match((await check("some-project-tool check; if true; then", [], deny))?.reason ?? "", /denied by/);
});
