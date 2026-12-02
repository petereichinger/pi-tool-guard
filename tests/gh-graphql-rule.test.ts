import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseBashArgumentCommand } from "../extensions/tool-guard/bash-argument-rules.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { addPersistentRule, invalidateConfigCache, loadConfigs } from "../extensions/tool-guard/config-store.ts";
import { recognizeGhGraphqlRequest } from "../extensions/tool-guard/gh-graphql-rule.ts";
import { compileStoredBashRule, matchingBashRule, storedBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { invocationFromCommand } from "./fixtures/bash-rules.ts";
import { bashTui, control } from "./fixtures/rule-tui.ts";
import type { BashRule } from "../extensions/tool-guard/types.ts";

const query = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){title author{login}}}}";
const baseline = `gh api graphql --hostname github.com -f 'query=${query}' -f owner=octocat -F repo=hello -F number=13310`;
const otherNumber = baseline.replace("13310", "13311");

async function request(source = baseline) {
	return recognizeGhGraphqlRequest(await parseBashArgumentCommand(source));
}

async function pattern() {
	const result = await request();
	assert.ok(result);
	return result;
}

async function matches(rule: BashRule, source: string) {
	const command = await parseBashArgumentCommand(source);
	return matchingBashRule([rule], () => command) === rule;
}

test("GraphQL rules pin the request and normalize only query formatting", async () => {
	const argumentPattern = await pattern();
	const exact = compileStoredBashRule({ argumentPattern }, "session", "allow");
	const any = compileStoredBashRule({ argumentPattern: { ...argumentPattern, number: null } }, "session", "allow");
	assert.equal(await matches(exact, baseline), true);
	assert.equal(await matches(exact, otherNumber), false);
	assert.equal(await matches(any, otherNumber), true);
	const formatted = baseline.replace(query, query.replaceAll(",", ", ").replaceAll("{", " { ").replaceAll(":", " : ") + " # comment");
	assert.equal(await matches(exact, formatted), true);
	assert.equal(await matches(exact, baseline.replace(`'query=${query}'`, `query='${query}'`)), true);
	for (const source of [
		baseline.replace("title author", "author{login} title unused"),
		baseline.replace("title author{login}", "author{login} title"),
		baseline.replace("title author", "t:title author"),
		baseline.replace("author{login}", "author{url}"),
		baseline.replace("title author", "title body author"),
		baseline.replace("github.com", "example.com"),
		baseline.replace("owner=octocat", "owner=another"),
		baseline.replace("repo=hello", "repo=other"),
	]) assert.equal(await matches(any, source), false, source);
});

test("unsupported or dynamic GraphQL commands require normal approval", async () => {
	const any = compileStoredBashRule({ argumentPattern: { ...await pattern(), number: null } }, "session", "allow");
	for (const source of [
		baseline.replace(" --hostname github.com", ""),
		baseline.replace("--hostname github.com", "--hostname=github.com"),
		baseline.replace("-F number", "-f number"),
		baseline.replace("13310", "2147483648"),
		baseline.replace("13310", "123.0"),
		baseline.replace("13310", "@number.txt"),
		baseline.replace("13310", "true"),
		baseline.replace("13310", "001"),
		baseline.replace("repo=hello", "repo=true"),
		baseline.replace("repo=hello", "repo='{repo}'"),
		baseline.replace("repo=hello", "owner=hello"),
		baseline.replace("repo=hello", "repo=@-"),
		baseline.replace("$number:Int!", "$number:String!"),
		baseline.replace("$number:Int!", "$number:[Int!]"),
		baseline.replace("$number:Int!", "$number:Int!=1"),
		baseline.replace("number:$number", "number:13311"),
		baseline.replace("title author", "title(other:$number) author"),
		baseline.replace("title author", "title(other:$owner) author"),
		baseline.replace("title author", 'title(other:"\x9b31m") author'),
		baseline.replace("owner:$owner", "owner:\"octocat\""),
		baseline.replace("query(", "mutation("),
		baseline.replace(query, `${query} query Other{viewer{login}}`),
		baseline.replace("title author", "title @include(if:true) author"),
		baseline.replace("title author", "... on PullRequest { title } author"),
		baseline.replace(query, `${query.replace("title author", "...Fields author")} fragment Fields on PullRequest{title}`),
		baseline.replace(query, "@query.graphql"),
		baseline.replace(query, "@-"),
		baseline.replace(`-f 'query=${query}'`, "-F query=@-"),
		baseline.replace(`'query=${query}'`, '"query=$QUERY"'),
		baseline.replace("{title", "{\ntitle"),
		`${baseline} -F other=value`,
		`${baseline} -F number=13310`,
		`${baseline} --hostname github.com`,
		`${baseline} --method GET`,
		`${baseline} --paginate`,
		`${baseline} --input query.json`,
		`${baseline} --header 'Accept: text/plain'`,
		`${baseline} --unknown`,
		`${baseline} > output`,
		`${baseline}\nprintf done`,
	]) assert.equal(await matches(any, source), false, source);
});

test("saving a GraphQL rule in the confirmation flow allows only the approved request shape", async () => {
	const rules: BashRule[] = [];
	const config = { allowRules: [], denyRules: [] } as unknown as Awaited<ReturnType<typeof loadConfigs>>;
	const responses = ["Save allow rule…"];
	let saves = 0;
	const ctx = { cwd: process.cwd(), mode: "tui", hasUI: true, ui: {
		...bashTui(responses, (screen) => {
			assert.equal(rules.length, 0);
			const { select } = control(screen);
			select("[Exact] PR variable: number=13310 (Int)");
			select("Any number");
			select("Save & allow · Session");
		}),
		notify() {},
	} };
	assert.equal(await confirmShell(ctx, baseline, rules, [], config, () => saves++), undefined);
	assert.deepEqual(responses, []);
	assert.equal(saves, 1);
	assert.deepEqual(rules.map(storedBashRule), [{ argumentPattern: { ...await pattern(), number: null } }]);
	const check = (source: string) => confirmShell({ ...ctx, hasUI: false }, source, rules, [], config);
	assert.equal(await check(otherNumber), undefined);
	assert.equal((await check(otherNumber.replace("title", "body")))?.block, true);
});

test("GraphQL structured rules roundtrip through config and cannot override a deny", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "guard-graphql-"));
	try {
		const ctx = { cwd, hasUI: false, isProjectTrusted: () => true };
		const argumentPattern = { ...await pattern(), number: null };
		await addPersistentRule(ctx, "directory", "allow", argumentPattern);
		invalidateConfigCache();
		const config = await loadConfigs(ctx);
		const stored = JSON.parse(await readFile(config.directory.path, "utf8"));
		assert.deepEqual(stored.bash.allow, [{ argumentPattern }]);
		assert.deepEqual(config.directory.allowRules.map(storedBashRule), stored.bash.allow);
		assert.deepEqual(config.directory.errors, []);
		assert.equal(await confirmShell(ctx, otherNumber, [], [], config), undefined);
		assert.match((await confirmShell(ctx, otherNumber.replace("title", "body"), [], [], config))!.reason, /no UI/);
		const deny = [compileStoredBashRule(await invocationFromCommand(otherNumber), "session", "deny")];
		assert.match((await confirmShell(ctx, otherNumber, [], deny, config))!.reason, /denied by session deny rule/);
		assert.throws(() => compileStoredBashRule({ argumentPattern }, "session", "deny"), /only supported in allow/);
		assert.throws(() => compileStoredBashRule({ argumentPattern: { ...argumentPattern, query: "mutation {something}" } }, "session", "allow"), /Invalid GitHub GraphQL query/);
	} finally {
		invalidateConfigCache();
		await rm(cwd, { recursive: true, force: true });
	}
});
