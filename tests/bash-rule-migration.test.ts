import assert from "node:assert/strict";
import test from "node:test";
import { applyBashMigration, legacyBashRules, proposeExactLegacyRule } from "../extensions/tool-guard/bash-rule-migration.ts";
import { escapeRegExp } from "../extensions/tool-guard/regex.ts";
import type { PermissionConfig } from "../extensions/tool-guard/types.ts";

const anchored = (command: string) => `^${escapeRegExp(command)}$`;

test("deterministic proposals require an anchored literal invocation", async () => {
	const config = { bash: { allow: [{ source: anchored('npm "test"'), description: "Project tests" }] } };
	assert.deepEqual(await proposeExactLegacyRule(legacyBashRules(config)[0]!), {
		description: "Project tests", bashInvocation: { executable: "npm", argv: ["test"] },
	});
	for (const source of ["^npm\\s+test$", "^npm (test|run)$", ...[
		'npm test "$TARGET"', "npm test *.spec.js", "npm test 2>&1", "npm test; git status", "CI=1 npm test", "npm test $(pick_target)",
	].map(anchored)]) {
		assert.equal(await proposeExactLegacyRule(legacyBashRules({ bash: { allow: [source] } })[0]!), undefined, source);
	}
});

test("a complete migration replaces and removes in place; stale and invalid plans write nothing", async () => {
	const config: PermissionConfig = { bash: {
		allow: ["^npm test$", { bashInvocation: { executable: "pwd", argv: [] } }, "^other\\b"],
		deny: ["^rm file$", "^sudo\\b"],
		system: { disabledSets: ["git-workflow"] },
	}, write: { allowPaths: [{ kind: "exact", pattern: "/tmp/report" }] } };
	const original = structuredClone(config);
	const legacy = legacyBashRules(config);
	const replacements = await Promise.all(legacy.map(proposeExactLegacyRule));
	assert.throws(() => applyBashMigration(config, "global", legacy.slice(1), replacements), /changed/);
	assert.throws(() => applyBashMigration(config, "global", legacy, ["^legacy$", ...replacements.slice(1)]), /require migration/);
	assert.deepEqual(config, original);
	const next = applyBashMigration(config, "global", legacy, replacements);
	assert.deepEqual(legacyBashRules(next), []);
	assert.deepEqual(next.bash?.allow, [{ bashInvocation: { executable: "npm", argv: ["test"] } }, config.bash!.allow![1]]);
	assert.deepEqual(next.bash?.deny, [{ bashInvocation: { executable: "rm", argv: ["file"] } }]);
	assert.deepEqual(next.bash?.system, config.bash?.system);
	assert.deepEqual(next.write, config.write);
});
