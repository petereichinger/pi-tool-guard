import { staticShellWord } from "./shell-word.ts";

export type ShellAssignment = { name: string } & (
	{ value: "literal"; literal: string } | { value: "exit-status" | "unknown" }
);

export function standaloneAssignments(node: any): ShellAssignment[] | undefined {
	const nodes = node.type === "variable_assignment" ? [node]
		: node.type === "variable_assignments" ? node.namedChildren : undefined;
	if (!nodes?.length || node.hasError) return undefined;
	const assignments: ShellAssignment[] = [];
	for (const entry of nodes) {
		const name = entry.childForFieldName("name");
		if (entry.type !== "variable_assignment" || name?.type !== "variable_name" ||
			!/^[a-zA-Z_][a-zA-Z0-9_]*(?![\s\S])/.test(name.text) || !entry.text.startsWith(`${name.text}=`)) return undefined;
		const source = entry.text.slice(name.text.length + 1);
		if (["$?", '"$?"', "${?}", '"${?}"'].includes(source)) {
			assignments.push({ name: name.text, value: "exit-status" });
			continue;
		}
		const literal = staticShellWord(source, undefined, "assignment");
		assignments.push(literal === undefined ? { name: name.text, value: "unknown" } : { name: name.text, value: "literal", literal });
	}
	return assignments;
}
