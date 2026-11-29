export const MAX_BRACE_WORDS = 64;
const MAX_BRACE_SOURCE_LENGTH = 4096;
const part = /^[A-Za-z0-9_./+@%:-]+(?![\s\S])/;

export function expandLiteralBraceArgument(source: string, limit = MAX_BRACE_WORDS): string[] | undefined {
	if (!source.includes("{") || source.length > MAX_BRACE_SOURCE_LENGTH || source.startsWith("-")) return undefined;
	limit = Math.min(limit, MAX_BRACE_WORDS);
	let words = [""];
	let offset = 0;
	while (true) {
		const start = source.indexOf("{", offset);
		const literal = source.slice(offset, start === -1 ? undefined : start);
		if (literal && !part.test(literal)) return undefined;
		if (start === -1) {
			const expanded = words.map((word) => word + literal);
			return expanded.some((word) => word.startsWith("-")) ? undefined : expanded;
		}
		const end = source.indexOf("}", start + 1);
		if (end === -1) return undefined;
		const choices = source.slice(start + 1, end).split(",");
		if (choices.length < 2 || choices.some((choice) => !part.test(choice)) || words.length * choices.length > limit) return undefined;
		words = words.flatMap((word) => choices.map((choice) => word + literal + choice));
		offset = end + 1;
	}
}
