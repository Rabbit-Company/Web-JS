/**
 * Request URL helpers shared by the middleware that look at paths.
 */

/**
 * Parses a request URL. Bun reports only the path, such as "/login?next=1", when the Host header is missing or
 * malformed, which `new URL()` alone refuses.
 *
 * @param url - The value of Request.url
 * @returns The parsed URL, with "localhost" as the host when the request has none
 */
export function parseRequestUrl(url: string): URL {
	return new URL(url.startsWith("/") ? `http://localhost${url}` : url);
}

/**
 * Brings different spellings of one path to the same form, like routing does: empty segments are dropped and
 * percent-encoded segments are decoded. Segments with malformed encoding are kept as they are.
 *
 * @param pathname - The request pathname
 * @returns The normalized path
 */
export function normalizePath(pathname: string): string {
	const segments = pathname.split("/").filter(Boolean);
	for (let i = 0; i < segments.length; i++) {
		try {
			segments[i] = decodeURIComponent(segments[i]!);
		} catch {}
	}
	return "/" + segments.join("/");
}

/**
 * Tests a pattern from its start. Patterns with the "g" or "y" flag otherwise continue where the last test ended,
 * so they would miss every other request.
 *
 * @param pattern - The pattern to test
 * @param value - The value to test it with
 * @returns Whether the pattern matches
 */
export function testPattern(pattern: RegExp, value: string): boolean {
	pattern.lastIndex = 0;
	return pattern.test(value);
}
