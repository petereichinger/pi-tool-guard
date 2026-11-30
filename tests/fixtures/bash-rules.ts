import assert from "node:assert/strict";
import { parseBashArgumentCommand } from "../../extensions/tool-guard/bash-argument-rules.ts";
import { staticShellWord } from "../../extensions/tool-guard/shell-word.ts";

export function invocation(executable: string, ...argv: string[]) {
	return { bashInvocation: { executable, argv } };
}

export async function invocationFromCommand(command: string) {
	const parsed = await parseBashArgumentCommand(command);
	assert.ok(parsed, `Expected a simple command: ${command}`);
	assert.ok(parsed.arguments.every((argument) => argument.kind !== "expansion"), command);
	const executable = staticShellWord(parsed.executable);
	assert.notEqual(executable, undefined, command);
	return invocation(executable!, ...parsed.arguments.map((argument) => argument.value));
}
