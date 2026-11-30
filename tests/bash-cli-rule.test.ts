import assert from "node:assert/strict";
import test from "node:test";
import { compileCliRule, matchesCliRule, type CliRuleSpec } from "../extensions/tool-guard/bash-cli-rule.ts";

function spec(): CliRuleSpec {
	return {
		id: "fixture.read",
		bashCommand: {
			executable: ["fixture"],
			redirects: "read-or-discard",
			arguments: {
				options: [
					{ names: ["-a", "-A", "--all"], takes: "none" },
					{ names: ["-b", "--brief"], takes: "none" },
					{ names: ["-n", "--lines"], takes: "unsigned-integer" },
				],
				operands: { type: "known-value", min: 0, max: 2 },
				terminator: "--",
				unknownOptions: "no-match",
			},
		},
	};
}

function matches(rule: CliRuleSpec, argv: string[]): boolean {
	return matchesCliRule(rule, { executable: "fixture", argv, redirects: "none" });
}

function check(rule: CliRuleSpec, expected: boolean, cases: string[][]) {
	for (const argv of cases) assert.equal(matches(rule, argv), expected, JSON.stringify(argv));
}

function enabled(): CliRuleSpec {
	const rule = spec();
	rule.bashCommand.arguments.shortClusters = true;
	rule.bashCommand.arguments.options[2] = { names: ["-n", "--lines"], takes: "unsigned-integer", attached: true };
	return compileCliRule(rule);
}

test("Git helper modes preserve existing user rules and opt into arbitrary trusted helpers", () => {
	for (const mode of ["absent", "absent-or-trusted-defaults", "absent-or-trusted"] as const) {
		const input = spec();
		Object.assign(input.bashCommand, { gitTarget: "resolved", gitExternalHelpers: mode });
		const rule = compileCliRule(input);
		assert.deepEqual(rule, input);
		for (const resolved of [false, true]) {
			for (const absent of [false, true]) {
				for (const trusted of [false, true]) {
					for (const standard of [false, true]) {
						const facts = {
							executable: "fixture", argv: [], redirects: "none" as const,
							...(resolved ? { gitTargetResolved: true as const } : {}),
							...(absent ? { gitExternalHelpersAbsent: true as const } : {}),
							...(trusted ? { gitTargetIsCurrentTrusted: true as const } : {}),
							...(standard ? { gitOnlyStandardHelpers: true as const } : {}),
						};
						const expected = resolved && (absent || (trusted &&
							(mode === "absent-or-trusted" || (mode === "absent-or-trusted-defaults" && standard))));
						assert.equal(matchesCliRule(rule, facts), expected, JSON.stringify({ mode, facts }));
					}
				}
			}
		}
	}
});

test("Git helper modes require resolved targets and reject unknown modes", () => {
	for (const mode of ["absent", "absent-or-trusted-defaults", "absent-or-trusted"]) {
		const input = spec();
		Object.assign(input.bashCommand, { gitExternalHelpers: mode });
		assert.throws(() => compileCliRule(input), /Invalid Bash CLI rule/);
	}
	for (const mode of ["trusted", "any", "", null, true]) {
		const input = spec();
		Object.assign(input.bashCommand, { gitTarget: "resolved", gitExternalHelpers: mode });
		assert.throws(() => compileCliRule(input), /Invalid Bash CLI rule/);
	}
});

test("new syntax is opt-in and existing separate options remain unchanged", () => {
	const rule = compileCliRule(spec());
	assert.deepEqual(rule, spec());
	check(rule, true, [[], ["-a", "-b"], ["--lines", "20"], ["-n", "0"], ["file", "-n", "20"]]);
	check(rule, false, [["-ab"], ["-n20"], ["--lines=20"], ["-n"], ["-n", "-1"], ["-a", "--all"]]);
});

test("clusters accept only declared no-value short options and reject duplicate aliases", () => {
	const input = spec();
	input.bashCommand.arguments.shortClusters = true;
	const rule = compileCliRule(input);
	assert.deepEqual(rule, input);
	check(rule, true, [["-ab"], ["-ba"], ["-Ab"], ["-ab", "-n", "20"]]);
	check(rule, false, [
		["-aa"], ["-aA"], ["-aba"], ["-ab", "--all"], ["--brief", "-ab"],
		["-ax"], ["-axb"], ["-xn20"], ["-an20"], ["-an", "20"], ["-na", "20"],
		["-n20"], ["--ab"], ["-a=b"], ["-a-b"], ["-ab\n"],
	]);
});

test("literal long options with an attached value require the complete argument", () => {
	const input = spec();
	input.bashCommand.arguments.options.push({ names: ["--sort=-version:refname"], takes: "none" });
	const rule = compileCliRule(input);
	assert.deepEqual(rule, input);
	check(rule, true, [["--sort=-version:refname"]]);
	check(rule, false, [["--sort=refname"], ["--sort", "-version:refname"], ["--sort=-version:refname", "--sort=-version:refname"]]);
	input.bashCommand.arguments.options[3] = { names: ["--sort=-version:refname"], takes: "token" };
	assert.throws(() => compileCliRule(input), /Invalid Bash CLI rule/);
});

test("attached numeric values use each declared alias's exact syntax", () => {
	const input = spec();
	input.bashCommand.arguments.options[2] = { names: ["-n", "--lines"], takes: "unsigned-integer", attached: true };
	const rule = compileCliRule(input);
	assert.deepEqual(rule, input);
	check(rule, true, [["-n20"], ["--lines=20"], ["-n0"], ["--lines=00020"], ["-n", "20"], ["--lines", "20"]]);
	check(rule, false, [
		["-ab"], ["-n=20"], ["--lines20"], ["--line=20"], ["-x20"], ["--other=20"],
		["-n-20"], ["--lines=-20"], ["-n+20"], ["-n2.0"], ["-n2e1"], ["-n２０"],
		["-n20\n"], ["--lines=20\n"], ["-n20x"], ["-n 20"], ["--lines="],
		["-n20", "--lines", "20"], ["--lines=20", "-n20"],
	]);
});

test("numeric shorthand is opt-in, shares its option's value pattern and counts as an alias", () => {
	check(compileCliRule(spec()), false, [["-4"]]);
	const input = enabled();
	input.bashCommand.arguments.options[2] = {
		names: ["-n", "--lines"], takes: "unsigned-integer", attached: true, numericShorthand: true, valuePattern: "[0-9]{1,2}",
	};
	const rule = compileCliRule(input);
	assert.deepEqual(rule, input);
	check(rule, true, [["-0"], ["-25", "-ab"], ["file", "-4"], ["-4", "--", "-100"]]);
	check(rule, false, [["-100"], ["-4x"], ["-4\n"], ["--4"], ["-4", "-5"], ["-4", "-n5"], ["--lines=4", "-5"]]);
	for (const option of [
		{ names: ["-4"], takes: "none" } as const,
		{ names: ["--other"], takes: "unsigned-integer", numericShorthand: true } as const,
	]) {
		const ambiguous = structuredClone(rule);
		ambiguous.bashCommand.arguments.options.push({ ...option, names: [...option.names] });
		assert.throws(() => compileCliRule(ambiguous), /Invalid Bash CLI rule/);
	}
});

test("required attached values reject missing and separate values", () => {
	const input = spec();
	input.bashCommand.arguments.options[2] = {
		names: ["--lines"], takes: "unsigned-integer", attached: true, attachedOnly: true,
	};
	const rule = compileCliRule(input);
	assert.deepEqual(rule, input);
	check(rule, true, [["--lines=3"], ["--lines=3", "file"]]);
	check(rule, false, [["--lines", "3"], ["--lines"], ["--lines="], ["--lines=-3"]]);
	Object.assign(input.bashCommand.arguments.options[2], { optionalValue: true });
	assert.throws(() => compileCliRule(input), /Invalid Bash CLI rule/);
});

test("optional attached values do not consume the next option or operand", () => {
	const input = spec();
	input.bashCommand.arguments.options[2] = {
		names: ["-n", "--lines"], takes: "unsigned-integer", attached: true, optionalValue: true, maxOccurrences: "unlimited",
	};
	const rule = compileCliRule(input);
	assert.deepEqual(rule, input);
	check(rule, true, [["-n", "--brief"], ["--lines", "file"], ["-n", "--lines=2", "-n3", "--lines"]]);
	check(rule, false, [["-n", "--unknown"], ["--lines="], ["-nX"], ["-n", "file", "extra", "overflow"]]);
	for (const change of [{ attached: undefined }, { optionalValue: false }, { maxOccurrences: "any" }]) {
		const invalid = structuredClone(input);
		Object.assign(invalid.bashCommand.arguments.options[2], change);
		assert.throws(() => compileCliRule(invalid), /Invalid Bash CLI rule/);
	}
});

test("attached parsing does not invent aliases or enable other numeric options", () => {
	const input = spec();
	input.bashCommand.arguments.options = [
		{ names: ["-n"], takes: "unsigned-integer", attached: true },
		{ names: ["--lines"], takes: "unsigned-integer" },
		{ names: ["--count"], takes: "unsigned-integer", attached: true },
	];
	const rule = compileCliRule(input);
	check(rule, true, [["-n20"], ["--count=20"], ["--lines", "20"]]);
	check(rule, false, [["--lines=20"], ["--n=20"], ["-count20"], ["--count20"]]);
});

test("combined opt-ins keep numeric options out of clusters and do not absorb unknown options", () => {
	const rule = enabled();
	check(rule, true, [["-ab", "-n20"], ["--lines=20", "-ba"], ["-n20", "file"]]);
	check(rule, false, [
		["-abn20"], ["-nab20"], ["-bn", "20"], ["-n20", "--unknown"],
		["-abx"], ["--unknown=20"], ["--lines=20", "--lines=30"],
		["-n20", "-n", "30"], ["-ab", "--brief"], ["-n", "--unknown"],
	]);
});

test("terminator remains explicit and operands retain their bounds", () => {
	const rule = enabled();
	check(rule, true, [["--", "-abn20", "--unknown"], ["--", "--", "-n"], ["-"], ["-ab", "--", "-ab"]]);
	check(rule, false, [["--", "a", "b", "c"], ["file", "--unknown"], ["-n", "--", "20"]]);
	const bounded = enabled();
	bounded.bashCommand.arguments.operands = { type: "known-value", min: 1, max: 1 };
	check(bounded, true, [["-ab", "-n20", "file"], ["--", "--unknown"]]);
	check(bounded, false, [["-ab", "-n20"], ["-n20", "a", "b"]]);
});

test("new fields enforce literal true, strict keys, and numeric-only attached values", () => {
	for (const value of [false, undefined, null, 1, "true", {}]) {
		const input = spec();
		Object.assign(input.bashCommand.arguments, { shortClusters: value });
		assert.throws(() => compileCliRule(input), /Invalid Bash CLI rule/);
		const numeric = spec();
		Object.assign(numeric.bashCommand.arguments.options[2], { attached: value });
		assert.throws(() => compileCliRule(numeric), /Invalid Bash CLI rule/);
		Object.assign(numeric.bashCommand.arguments.options[2], { attached: true, numericShorthand: value });
		assert.throws(() => compileCliRule(numeric), /Invalid Bash CLI rule/);
	}
	for (const change of [
		{ attached: true }, { attached: false }, { numericShorthand: true }, { extra: true }, { shortClusters: true },
	]) {
		const input = spec();
		Object.assign(input.bashCommand.arguments.options[0], change);
		assert.throws(() => compileCliRule(input), /Invalid Bash CLI rule/);
	}
	for (const field of ["attached", "shortCluster", "extra"]) {
		const input = spec();
		Object.assign(input.bashCommand.arguments, { [field]: true });
		assert.throws(() => compileCliRule(input), /Invalid Bash CLI rule/);
	}
	for (const names of [["-a", "-a"], ["-a", "--all"], ["-ab"], ["--lines="], ["--lines=two words"]]) {
		const input = enabled();
		input.bashCommand.arguments.options.push({ names, takes: "none" });
		assert.throws(() => compileCliRule(input), /Invalid Bash CLI rule/);
	}
});

test("executable, redirects, and known argument checks still apply", () => {
	const rule = enabled();
	for (const redirects of ["none", "read", "discard"] as const) {
		assert.equal(matchesCliRule(rule, { executable: "fixture", argv: ["-ab", "-n20"], redirects }), true);
	}
	for (const redirects of ["write", "unknown"] as const) {
		assert.equal(matchesCliRule(rule, { executable: "fixture", argv: ["-ab"], redirects }), false);
	}
	assert.equal(matchesCliRule(rule, { executable: "other", argv: ["-ab"], redirects: "none" }), false);
	check(rule, false, [["-ab\0"], ["--", "file\0"]]);
});
