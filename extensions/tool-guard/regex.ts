export function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function fullMatchRegex(source: string): RegExp {
	// Validate on its own before wrapping, so the source cannot close the wrapper.
	new RegExp(source);
	return new RegExp(`^(?:${source})(?![\\s\\S])`);
}
