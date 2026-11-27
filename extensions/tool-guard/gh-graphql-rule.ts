import { Kind, parse, stripIgnoredCharacters, visit, type VariableNode } from "graphql";
import type { BashArgumentCommand } from "./bash-argument-rules.ts";

export type GhGraphqlPattern = {
	kind: "gh-graphql";
	host: "github.com";
	owner: string;
	repo: string;
	query: string;
	number: string | null;
};

type GhGraphqlRequest = Omit<GhGraphqlPattern, "number"> & { number: string };

function normalizeQuery(source: string): string | undefined {
	if (/[\x00-\x08\x0a-\x1f\x7f-\x9f]/.test(source)) return undefined;
	try {
		const document = parse(source, { noLocation: true, maxTokens: 4096 });
		const [operation] = document.definitions;
		if (document.definitions.length !== 1 || operation.kind !== Kind.OPERATION_DEFINITION || operation.operation !== "query") return undefined;
		const declarations = operation.variableDefinitions ?? [];
		if (declarations.length !== 3) return undefined;
		const allowedVariables = new Set<VariableNode>();
		for (const [name, type] of [["owner", "String"], ["repo", "String"], ["number", "Int"]]) {
			const declaration = declarations.find(({ variable }) => variable.name.value === name);
			if (!declaration || declaration.defaultValue) return undefined;
			const named = declaration.type.kind === Kind.NON_NULL_TYPE ? declaration.type.type : declaration.type;
			if (named.kind !== Kind.NAMED_TYPE || named.name.value !== type) return undefined;
			allowedVariables.add(declaration.variable);
		}
		const [repository, ...otherRootFields] = operation.selectionSet.selections;
		if (otherRootFields.length || repository.kind !== Kind.FIELD || repository.name.value !== "repository") return undefined;
		const [pullRequest, ...otherRepoFields] = repository.selectionSet?.selections ?? [];
		if (!pullRequest || otherRepoFields.length || pullRequest.kind !== Kind.FIELD || pullRequest.name.value !== "pullRequest" || !pullRequest.selectionSet) return undefined;
		for (const [field, bindings] of [[repository, [["owner", "owner"], ["name", "repo"]]], [pullRequest, [["number", "number"]]]] as const) {
			if (field.arguments?.length !== bindings.length) return undefined;
			for (const [argument, variable] of bindings) {
				const value = field.arguments.find(({ name }) => name.value === argument)?.value;
				if (value?.kind !== Kind.VARIABLE || value.name.value !== variable) return undefined;
				allowedVariables.add(value);
			}
		}
		let valid = true;
		visit(document, {
			Variable(node) { if (!allowedVariables.has(node)) valid = false; },
			Directive() { valid = false; },
			FragmentSpread() { valid = false; },
			InlineFragment() { valid = false; },
			StringValue(node) { if (node.block) valid = false; },
		});
		return valid ? stripIgnoredCharacters(source) : undefined;
	} catch {
		return undefined;
	}
}

const ownerName = /^[A-Za-z0-9-]+(?![\s\S])/;
const repoName = /^[A-Za-z0-9_.-]+(?![\s\S])/;
const prNumber = (value: string) => /^[1-9][0-9]{0,9}(?![\s\S])/.test(value) && Number(value) <= 2147483647;

export function recognizeGhGraphqlRequest(command: BashArgumentCommand | undefined): GhGraphqlRequest | undefined {
	if (command?.executable !== "gh" || command.arguments.length !== 12) return undefined;
	const args = command.arguments;
	if (!["api", "graphql", "--hostname", "github.com"].every((expected, index) => args[index].raw === expected)) return undefined;
	const fields = new Map<string, string>();
	for (let index = 4; index < args.length; index += 2) {
		const flag = args[index].raw;
		const { raw, value, kind } = args[index + 1];
		const separator = value.indexOf("=");
		if (kind === "expansion" || separator < 0) return undefined;
		const key = value.slice(0, separator);
		const payload = value.slice(separator + 1);
		if (fields.has(key)) return undefined;
		const quoted = !payload.includes("'") && (raw === `'${value}'` || raw === `${key}='${payload}'`);
		if (key === "query") {
			if (flag !== "-f" || !quoted) return undefined;
		} else {
			if (!quoted && raw !== value) return undefined;
			if (key === "number") {
				if (flag !== "-F" || !prNumber(payload)) return undefined;
			} else if (key === "owner" || key === "repo") {
				if (!(key === "owner" ? ownerName : repoName).test(payload)) return undefined;
				// Typed fields also interpret integers, booleans, null, file paths and gh placeholders.
				if (flag !== "-f" && (flag !== "-F" || /^(?:[+-]?[0-9]+|true|false|null)$/.test(payload))) return undefined;
			} else return undefined;
		}
		fields.set(key, payload);
	}
	const query = normalizeQuery(fields.get("query")!);
	if (!query) return undefined;
	return { kind: "gh-graphql", host: "github.com", owner: fields.get("owner")!, repo: fields.get("repo")!, query, number: fields.get("number")! };
}

export function compileGhGraphqlPattern(value: Record<string, unknown>): GhGraphqlPattern {
	const { kind, host, owner, repo, query, number } = value;
	if (Object.keys(value).length !== 6 || kind !== "gh-graphql" || host !== "github.com" ||
		typeof owner !== "string" || !ownerName.test(owner) || typeof repo !== "string" || !repoName.test(repo) ||
		typeof query !== "string" || (number !== null && (typeof number !== "string" || !prNumber(number)))) {
		throw new Error("Invalid GitHub GraphQL rule.");
	}
	const normalized = normalizeQuery(query);
	if (!normalized) throw new Error("Invalid GitHub GraphQL query for a PR rule.");
	return { kind, host, owner, repo, query: normalized, number };
}

export function matchesGhGraphqlPattern(pattern: GhGraphqlPattern, command: BashArgumentCommand): boolean {
	const request = recognizeGhGraphqlRequest(command);
	return request !== undefined && request.host === pattern.host && request.owner === pattern.owner && request.repo === pattern.repo &&
		request.query === pattern.query && (pattern.number === null || request.number === pattern.number);
}
