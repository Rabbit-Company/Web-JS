/**
 * Cross-site request forgery protection based on the Sec-Fetch-Site and Origin headers that browsers send.
 *
 * @module
 */
import type { Context, Middleware } from "@rabbit-company/web";
import { parseRequestUrl } from "./internal/url.ts";

/**
 * Options for the CSRF middleware.
 */
export interface CsrfOptions<T extends Record<string, unknown>, B extends Record<string, unknown>> {
	/**
	 * Other origins allowed to send unsafe requests, such as "https://app.example.com".
	 * The request's own origin is always allowed. List the public origin here when a proxy changes the Host header.
	 * Can be a string, an array of strings, or a function.
	 */
	origin?: string | string[] | ((origin: string, ctx: Context<T, B>) => boolean | Promise<boolean>);

	/**
	 * Methods that are never checked. Default: ["GET", "HEAD", "OPTIONS"]
	 */
	safeMethods?: string[];

	/**
	 * Response body for refused requests. Default: "Cross-site request refused"
	 */
	message?: string;

	/**
	 * Status code for refused requests. Default: 403
	 */
	statusCode?: number;

	/**
	 * Returns true to skip the check for a request.
	 */
	skip?: (ctx: Context<T, B>) => boolean | Promise<boolean>;
}

/**
 * Refuses unsafe requests (POST, PUT, PATCH, DELETE and others) that a browser sends from another site.
 *
 * A request is allowed when Sec-Fetch-Site is "same-origin" or "none", or when its Origin is the request's
 * own origin or one of the allowed origins. Requests without either header come from clients that are not
 * browsers, such as curl or other servers, and are allowed, since browsers always send at least one of them
 * on cross-site unsafe requests.
 *
 * @param options - Allowed origins and response settings
 * @returns The CSRF middleware
 *
 * @example
 * ```typescript
 * import { Web } from "@rabbit-company/web";
 * import { csrf } from "@rabbit-company/web-middleware/csrf";
 *
 * const app = new Web();
 * app.use(csrf());
 *
 * // Behind a proxy that rewrites Host, list the public origin
 * app.use(csrf({ origin: "https://mail.example.com" }));
 * ```
 */
export function csrf<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>>(
	options: CsrfOptions<T, B> = {},
): Middleware<T, B> {
	const { origin, message = "Cross-site request refused", statusCode = 403, skip } = options;
	const safeMethods = new Set((options.safeMethods ?? ["GET", "HEAD", "OPTIONS"]).map((method) => method.toUpperCase()));
	const allowedList = typeof origin === "string" ? [origin] : Array.isArray(origin) ? origin : [];
	const allowed = new Set(allowedList.map(normalizeOrigin).filter((value): value is string => value !== null));
	const check = typeof origin === "function" ? origin : undefined;

	return async (ctx: Context<T, B>, next) => {
		// Browsers send cookies with WebSocket handshakes to other sites and don't apply CORS to them,
		// so an upgrade is checked although it is a GET request
		const isUpgrade = ctx.req.headers.get("upgrade")?.toLowerCase() === "websocket";
		if (!isUpgrade && safeMethods.has(ctx.req.method.toUpperCase())) return next();
		if (skip && (await skip(ctx))) return next();

		const site = ctx.req.headers.get("sec-fetch-site")?.toLowerCase();
		if (site === "same-origin" || site === "none") return next();

		const requestOrigin = ctx.req.headers.get("origin");
		if (requestOrigin === null) {
			if (site === undefined) return next();
			return ctx.text(message, statusCode);
		}

		const normalized = normalizeOrigin(requestOrigin);
		if (normalized !== null) {
			if (normalized === normalizeOrigin(ctx.req.url) || allowed.has(normalized)) return next();
			// Some browsers leave Sec-Fetch-Site out of WebSocket handshakes. Only the host is compared then, because
			// the scheme differs when a proxy in front of the app handles TLS
			if (isUpgrade && site === undefined && new URL(normalized).host === parseRequestUrl(ctx.req.url).host) return next();
			if (check && (await check(normalized, ctx))) return next();
		}

		return ctx.text(message, statusCode);
	};
}

/**
 * Reduces a URL or origin to its scheme, host and port, or null when it has none (such as "null").
 *
 * @param value - The URL or origin
 * @returns The origin, or null
 */
function normalizeOrigin(value: string): string | null {
	try {
		const url = new URL(value);
		return url.origin === "null" ? null : url.origin;
	} catch {
		return null;
	}
}
