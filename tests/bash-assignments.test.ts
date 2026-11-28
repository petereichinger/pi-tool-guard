import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { evaluateBashAnalysis } from "../extensions/tool-guard/bash-evaluation.ts";
import { compileStoredBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { loadSystemPolicy } from "../extensions/tool-guard/system-policy.ts";
import type { BashRule, LoadedConfigState, PermissionConfig } from "../extensions/tool-guard/types.ts";

const assignmentRuleId = "shell.assign-local";
const testEnvironment = ["guard_assignment_value", "guard_assignment_copy", "guard_assignment_status", "result", "type_result",
	"BASH_ENV", "ENV", "SHELLOPTS", "BASH_FUNC_guard_assignment_shell_function%%"];

function cleanEnvironment(t: TestContext) {
	const previous = new Map(testEnvironment.map((name) => [name, process.env[name]]));
	for (const name of testEnvironment) delete process.env[name];
	t.after(() => {
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
}

async function evaluate(source: string, options: {
	system?: PermissionConfig;
	allow?: BashRule[];
	deny?: BashRule[];
	allowedOnce?: Set<number>;
} = {}) {
	const policy = await loadSystemPolicy(options.system ?? {});
	assert.deepEqual(policy.errors, []);
	const analysis = await analyzeBash(source, process.cwd());
	assert.equal(analysis.parserAvailable, true, analysis.error);
	assert.ok(analysis.commands.length > 0, source);
	const config = { allowRules: policy.rules, denyRules: [] } as unknown as LoadedConfigState;
	return evaluateBashAnalysis(analysis, options.allowedOnce ?? new Set(), options.allow ?? [], options.deny ?? [], config);
}

async function approved(source: string) {
	const result = await evaluate(source);
	assert.equal(result.denied, undefined, source);
	assert.deepEqual(result.pendingDangerous.map(({ command }) => command), [], source);
	assert.ok(result.commands.some(({ ruleDecision }) => ruleDecision?.type === "allow"
		&& ruleDecision.rule.scope === "system" && ruleDecision.rule.cliRule?.id === assignmentRuleId), source);
	return result;
}

async function pending(source: string) {
	const result = await evaluate(source);
	assert.equal(result.denied, undefined, source);
	assert.ok(result.pendingDangerous.length > 0, source);
	return result;
}

test("standalone local assignments allow literals, quotes, empty values, and exit status", async (t) => {
	cleanEnvironment(t);
	for (const source of [
		"guard_assignment_value=literal", "guard_assignment_value=123", "guard_assignment_value=",
		"guard_assignment_value='two words'", 'guard_assignment_value="two words"',
		"guard_assignment_value='$(touch output) $HOME `id`'", 'guard_assignment_value="literal\\$text"',
		"guard_assignment_status=$?", 'guard_assignment_status="$?"', "guard_assignment_status=${?}",
	]) {
		const result = await approved(source);
		assert.equal(result.commands.length, 1, source);
		assert.equal(result.commands[0].command, source);
		assert.equal(result.commands[0].ruleDecision?.rule.cliRule?.id, assignmentRuleId, source);
	}
});

test("grouped assignments and real separators preserve assignment ordering", async (t) => {
	cleanEnvironment(t);
	for (const source of [
		"guard_assignment_value=first guard_assignment_copy=second",
		'guard_assignment_value=first guard_assignment_copy="$?"',
		'guard_assignment_value=first; guard_assignment_copy=second',
		'guard_assignment_value=first\nguard_assignment_copy=second',
		'guard_assignment_value=first && guard_assignment_copy=second',
	]) await approved(source);

	for (const source of [
		'guard_assignment_value=first guard_assignment_copy="$guard_assignment_value"',
		'guard_assignment_value=first; guard_assignment_copy="$guard_assignment_value"',
		'guard_assignment_copy="$guard_assignment_value" guard_assignment_value=first',
		'guard_assignment_copy="$guard_assignment_value"; guard_assignment_value=first',
		'guard_assignment_copy="$guard_assignment_value"\nguard_assignment_value=first',
	]) await pending(source);

	const source = "guard_assignment_value=first; guard_assignment_copy=second\nguard_assignment_status=$?";
	const result = await approved(source);
	assert.deepEqual(result.commands.map(({ command, splitter }) => [command, splitter]), [
		["guard_assignment_value=first", undefined], ["guard_assignment_copy=second", ";"], ["guard_assignment_status=$?", undefined],
	]);
	for (const command of result.commands) assert.equal(command.ruleDecision?.rule.cliRule?.id, assignmentRuleId);
});

test("status captures appear once between the original commands", async (t) => {
	cleanEnvironment(t);
	const source = 'npm test > /tmp/test.log 2>&1; result=$?; rg --no-config test /tmp/test.log; type_result=$?; test "$result" -eq 0 && test "$type_result" -eq 0';
	const result = await evaluate(source);
	assert.deepEqual(result.commands.map(({ command, splitter }) => [command, splitter]), [
		["npm test > /tmp/test.log 2>&1", undefined], ["result=$?", ";"],
		["rg --no-config test /tmp/test.log", ";"], ["type_result=$?", ";"],
		['test "$result" -eq 0', ";"], ['test "$type_result" -eq 0', "&&"],
	]);
	assert.deepEqual(result.commands.filter(({ ruleDecision }) => ruleDecision?.rule.cliRule?.id === assignmentRuleId).map(({ command }) => command), [
		"result=$?", "type_result=$?",
	]);
});

test("inherited environment names and shell-control names are not local assignments", async (t) => {
	cleanEnvironment(t);
	process.env.guard_assignment_value = "inherited";
	await pending("guard_assignment_value=replacement");
	process.env.guard_assignment_value = "";
	await pending("guard_assignment_value=replacement");
	delete process.env.guard_assignment_value;
	await approved("guard_assignment_value=replacement");

	for (const name of ["PATH", "HOME", "IFS", "CDPATH", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PROMPT_COMMAND", "PS4", "LD_PRELOAD"]) {
		await pending(`${name}=literal`);
	}
	for (const source of ["guard_assignment_value+=literal", "guard_assignment_value[0]=literal", "1invalid=literal"]) {
		await pending(source);
	}
});

test("set and export leave later assignment state unknown", async (t) => {
	cleanEnvironment(t);
	for (const prefix of ["set -a", "set +a", "export guard_assignment_value", "export guard_assignment_value=exported"]) {
		const source = `${prefix}; guard_assignment_copy=literal`;
		const result = await pending(source);
		const assignment = result.commands.find(({ command }) => command === "guard_assignment_copy=literal");
		assert.ok(assignment, source);
		assert.equal(assignment.ruleDecision, undefined, source);
	}
});

test("startup configuration and inherited shell functions make assignment state uncertain", async (t) => {
	cleanEnvironment(t);
	for (const name of ["BASH_ENV", "ENV", "SHELLOPTS"]) {
		process.env[name] = "fixture";
		await pending("guard_assignment_copy=literal");
		delete process.env[name];
	}
	process.env["BASH_FUNC_guard_assignment_shell_function%%"] = "() { :; }";
	const result = await pending("guard_assignment_shell_function; guard_assignment_copy=literal");
	assert.deepEqual(result.pendingDangerous.map(({ command }) => command), ["guard_assignment_shell_function", "guard_assignment_copy=literal"]);
});

test("executable substitutions and arithmetic never receive assignment approval", async (t) => {
	cleanEnvironment(t);
	for (const source of [
		"guard_assignment_value=$(pwd)", 'guard_assignment_value="$(pwd)"', "guard_assignment_value=`pwd`",
		"guard_assignment_value=$((1 + 2))", "guard_assignment_value=$((guard_assignment_copy=1))",
		"guard_assignment_value=$(( $(pwd) + 1 ))", "guard_assignment_value=<(pwd)",
		"guard_assignment_value=${guard_assignment_copy:=literal}", "guard_assignment_value=prefix:~",
	]) {
		const result = await pending(source);
		assert.equal(result.commands.some(({ ruleDecision }) => ruleDecision?.rule.cliRule?.id === assignmentRuleId), false, source);
	}
});

test("redirected and inline assignments still require approval", async (t) => {
	cleanEnvironment(t);
	for (const source of [
		"guard_assignment_value=literal > output", "guard_assignment_value=literal >> output",
		"guard_assignment_value=literal 2>&1", "guard_assignment_value=literal > $guard_assignment_copy",
		"guard_assignment_value=literal pwd", "guard_assignment_value=literal cat README.md",
	]) await pending(source);
});

test("ordinary commands after assignments retain independent rule decisions", async (t) => {
	cleanEnvironment(t);
	const allowed = await approved("guard_assignment_value=literal; pwd");
	assert.deepEqual(allowed.commands.map(({ command, ruleDecision }) => [command, ruleDecision?.rule.cliRule?.id]), [
		["guard_assignment_value=literal", assignmentRuleId], ["pwd", "pwd.print"],
	]);
	const result = await pending("guard_assignment_value=literal; some-project-tool check");
	assert.equal(result.commands[0].ruleDecision?.rule.cliRule?.id, assignmentRuleId);
	assert.deepEqual(result.pendingDangerous.map(({ command }) => command), ["some-project-tool check"]);
});

test("denies override assignment System rules, explicit allows, and allow-once", async (t) => {
	cleanEnvironment(t);
	const source = "guard_assignment_value=literal";
	const allow = compileStoredBashRule("^guard_assignment_value=literal$", "session", "allow");
	const deny = compileStoredBashRule("^guard_assignment_value=", "session", "deny");
	for (const options of [{ deny: [deny] }, { deny: [deny], allow: [allow], allowedOnce: new Set([0]) }]) {
		const result = await evaluate(source, options);
		assert.equal(result.denied?.command, source);
		assert.equal(result.denied?.ruleDecision?.type, "deny");
		assert.equal(result.denied?.ruleDecision?.rule, deny);
	}
});

test("disabling shell.assign-local or all System rules removes assignment approval", async (t) => {
	cleanEnvironment(t);
	const source = "guard_assignment_value=literal";
	await approved(source);
	for (const system of [
		{ bash: { system: { disabled: [assignmentRuleId] } } },
		{ bash: { system: { enabled: false } } },
	]) {
		const disabled = await evaluate(source, { system });
		assert.deepEqual(disabled.pendingDangerous.map(({ command }) => command), [source]);
		assert.equal(disabled.commands[0].ruleDecision, undefined);
		const allow = compileStoredBashRule("^guard_assignment_value=literal$", "session", "allow");
		const explicit = await evaluate(source, { system, allow: [allow] });
		assert.deepEqual(explicit.pendingDangerous, []);
		assert.equal(explicit.commands[0].ruleDecision?.rule, allow);
	}
	const unrelated = await evaluate("pwd", { system: { bash: { system: { disabled: [assignmentRuleId] } } } });
	assert.deepEqual(unrelated.pendingDangerous, []);
	assert.equal(unrelated.commands[0].ruleDecision?.rule.cliRule?.id, "pwd.print");
});
