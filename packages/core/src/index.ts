import type {
	BunServerInstance,
	BunWebSocketHandler,
	Context,
	DenoServerInstance,
	ListenOptions,
	MatchResult,
	Method,
	Middleware,
	MiddlewareRoute,
	Next,
	NodeServerInstance,
	Route,
	RouteMatch,
	Server,
	WebSocketData,
} from "./types.ts";

/**
 * Runtime detection utilities for identifying the current JavaScript runtime environment.
 * @internal
 */
const Runtime = {
	/** True if running in Bun runtime */
	isBun: typeof globalThis !== "undefined" && typeof (globalThis as any).Bun !== "undefined",
	/** True if running in Deno runtime */
	isDeno: typeof globalThis !== "undefined" && typeof (globalThis as any).Deno !== "undefined",
	/** True if running in Node.js runtime */
	isNode:
		typeof globalThis !== "undefined" &&
		typeof (globalThis as any).process !== "undefined" &&
		typeof (globalThis as any).Bun === "undefined" &&
		typeof (globalThis as any).Deno === "undefined",
	/** True if running in Cloudflare Workers */
	isCloudflareWorkers: typeof (globalThis as any).navigator !== "undefined" && (globalThis as any).navigator.userAgent === "Cloudflare-Workers",
};

/**
 * A node in the trie data structure used for efficient route matching.
 * Each node represents a path segment and can have static children, parameter children, or wildcard children.
 *
 * @template T - The type of the context state object
 */
class TrieNode<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> {
	/** Map of static path segments to their corresponding child nodes */
	children = new Map<string, TrieNode<T, B>>();
	/** Parameter child node with its parameter name (e.g., for ":id" routes) */
	paramChild?: { node: TrieNode<T, B>; name: string };
	/** Wildcard child node (for "*" routes that match remaining path segments) */
	wildcardChild?: TrieNode<T, B>;
	/** Array of middleware handlers to execute when this node represents a complete route */
	handlers?: Middleware<T, B>[];
	/** HTTP method this node handles (GET, POST, etc.) */
	method?: Method;
	/** Unique identifier for tracking this route for removal */
	routeId?: string;
	/** Registered path pattern of the route ending at this node (e.g., "/users/:id") */
	path?: string;
	/** Parameter names of the route ending at this node, in path order */
	paramNames?: string[];

	/**
	 * Creates a new TrieNode
	 * @param segment - The path segment this node represents
	 */
	constructor(public segment?: string) {}
}

/** Statuses of responses that can't have a body. Node.js and Deno refuse to create one with a body, even an empty one */
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

/** Frozen empty object used as default params to avoid object allocation */
const EMPTY_PARAMS = Object.freeze({});

/**
 * Percent-decodes a path segment, keeping it as it is when its escapes are malformed (such as "%E0%A4"),
 * so a bad request reaches the handler instead of failing with a server error.
 *
 * @param segment - The raw path segment
 * @returns The decoded segment, or the raw one
 */
function decodeSegment(segment: string): string {
	if (!segment.includes("%")) return segment;
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/** Finds "." and ".." path segments, also when percent-encoded, in a path with its optional query */
const DOT_SEGMENT = /^[^?#]*[\\/](?:\.|%2e){1,2}(?:[\\/?#]|$)/i;

/** Host header values accepted by the Node.js and Deno adapters: a host name or IP address with an optional port */
const HOST = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/**
 * Turns a Node.js request target into a path with its query.
 * Absolute targets ("http://host/path") keep only their path, and anything else becomes "/".
 *
 * @param target - The request target from IncomingMessage.url
 * @returns The path and query, always starting with "/"
 */
function nodeRequestTarget(target: unknown): string {
	if (typeof target !== "string") return "/";
	if (target.startsWith("/")) return target;
	if (/^https?:\/\//i.test(target)) {
		try {
			const url = new URL(target);
			return url.pathname + url.search;
		} catch {
			return "/";
		}
	}
	return "/";
}

/** A Node.js request body exposed as a web stream */
interface NodeBody {
	/** The body as a ReadableStream, read on demand */
	stream: ReadableStream<Uint8Array>;
	/** Drops whatever the handler did not read, once the response is sent */
	discard: () => void;
}

/**
 * Exposes a Node.js request body as a ReadableStream that reads from the socket only as fast as it is consumed,
 * so a large upload is never held in memory unless the handler reads it.
 *
 * @param req - The Node.js IncomingMessage
 * @returns The stream and a function that drains the rest after the response
 */
function nodeBodyStream(req: any): NodeBody {
	let done = false;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			req.on("data", (chunk: Uint8Array) => {
				if (done) return;
				controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
				if ((controller.desiredSize ?? 1) <= 0) req.pause();
			});
			req.on("end", () => {
				if (done) return;
				done = true;
				controller.close();
			});
			req.on("error", (error: unknown) => {
				if (done) return;
				done = true;
				controller.error(error);
			});
		},
		pull() {
			req.resume();
		},
		cancel() {
			done = true;
			req.resume();
		},
	});
	return {
		stream,
		discard: () => {
			if (done) return;
			done = true;
			req.resume();
		},
	};
}

/**
 * Reads the media type of a Content-Type header, without parameters and in lower case.
 *
 * @param header - The Content-Type header value
 * @returns The media type, such as "application/json", or an empty string
 */
function mediaType(header: string | null): string {
	if (!header) return "";
	const end = header.indexOf(";");
	return (end === -1 ? header : header.slice(0, end)).trim().toLowerCase();
}

/**
 * Wraps a middleware or handler so that it sees its own values of parameters whose names are used more than once,
 * both before and after it calls next().
 *
 * @param handler - The middleware or handler to wrap
 * @param own - The parameter values that belong to it
 * @returns The wrapped handler
 */
function withParams<T extends Record<string, unknown>, B extends Record<string, unknown>>(
	handler: Middleware<T, B>,
	own: Record<string, string>,
): Middleware<T, B> {
	return (ctx, next) => {
		Object.assign(ctx.params, own);
		return handler(ctx, async () => {
			try {
				return await next();
			} finally {
				Object.assign(ctx.params, own);
			}
		});
	};
}

/**
 * Copies a response body to a Node.js response only as fast as the client reads it,
 * and stops reading the body when the client disconnects.
 *
 * @param body - The response body
 * @param res - The Node.js ServerResponse
 */
async function writeNodeBody(body: ReadableStream<Uint8Array>, res: any): Promise<void> {
	const reader = body.getReader();
	let closed = false;
	let resume: (() => void) | undefined;

	const onDrain = () => resume?.();
	const onClose = () => {
		closed = true;
		reader.cancel().catch(() => {});
		resume?.();
	};
	res.on("drain", onDrain);
	res.on("close", onClose);
	if (res.destroyed) onClose();

	try {
		while (!closed) {
			const { done, value } = await reader.read();
			if (done || closed) break;
			if (!res.write(value)) {
				await new Promise<void>((resolve) => {
					resume = resolve;
					if (closed) resolve();
				});
				resume = undefined;
			}
		}
	} finally {
		res.off("drain", onDrain);
		res.off("close", onClose);
		reader.releaseLock();
	}
}

/**
 * Builds a request's query reader. Each request gets its own URLSearchParams, created on first use,
 * so changes made by one request never reach another one with the same URL.
 *
 * @param searchParams - The parsed (and possibly cached) query parameters
 * @returns A function returning the same per-request URLSearchParams on every call
 */
function queryReader(searchParams?: URLSearchParams): () => URLSearchParams {
	let query: URLSearchParams | undefined;
	return () => (query ??= new URLSearchParams(searchParams));
}

/**
 * High-performance web framework with trie-based routing, middleware support, and extensive caching.
 *
 * Features:
 * - Fast trie-based route matching
 * - Middleware support with method and path filtering
 * - Route scoping and sub-applications
 * - Built-in caching for improved performance
 * - Support for all standard HTTP methods
 * - Parameter extraction and wildcard routes
 * - Dynamic route and middleware removal
 * - Custom error and 404 handlers
 *
 * @template T - The type of the context state object that will be shared across middleware
 *
 * @example
 * ```typescript
 * const app = new Web<{ user: User }>();
 *
 * app.get('/users/:id', async (ctx, next) => {
 *   const user = await getUser(ctx.params.id);
 *   ctx.set('user', user);
 *   return ctx.json(user);
 * });
 *
 * // '/admin/*' covers /admin and every route below it
 * app.use('/admin/*', async (ctx, next) => {
 *   // Authentication middleware
 *   if (!ctx.get('user')?.isAdmin) {
 *     return ctx.json({ error: 'Unauthorized' }, 401);
 *   }
 *   return next();
 * });
 * ```
 */
export class Web<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> {
	/** Array of all registered routes */
	private routes: (Route<T, B> & { id: string })[] = [];
	/** Array of all registered middleware */
	private middlewares: (MiddlewareRoute<T, B> & { id: string })[] = [];
	/** Cache for method-specific middleware to avoid filtering on each request */
	private methodMiddlewareCache = new Map<Method, MiddlewareRoute<T, B>[]>();
	/** Cache for parsed URLs to avoid repeated parsing */
	private urlCache = new Map<string, { pathname: string; searchParams?: URLSearchParams }>();
	/** Cache for path segments to avoid repeated splitting */
	private segmentCache = new Map<string, string[]>();
	/** Cache for compiled route matchers */
	private matcherCache = new Map<string, (urlSegments: string[]) => MatchResult>();
	/** Cache for frequently matched routes */
	private routeMatchCache = new Map<string, RouteMatch<T, B> | null>();
	/** Counter for generating unique IDs */
	private idCounter = 0;
	/** WebSocket handler configuration for Bun runtime */
	private bunWebSocket?: BunWebSocketHandler;

	/** Trie roots for each HTTP method for fast route matching */
	private roots: Record<Method, TrieNode<T, B>> = {
		GET: new TrieNode(),
		POST: new TrieNode(),
		PUT: new TrieNode(),
		DELETE: new TrieNode(),
		PATCH: new TrieNode(),
		OPTIONS: new TrieNode(),
		HEAD: new TrieNode(),
	};

	/**
	 * Creates a new Web framework instance
	 */
	constructor() {
		this.handle = this.handle.bind(this);
		this.handleBun = this.handleBun.bind(this);
		this.handleCloudflare = this.handleCloudflare.bind(this);
	}

	/**
	 * Generates a unique ID for routes and middleware
	 * @private
	 */
	private generateId(): string {
		return `${Date.now()}-${++this.idCounter}`;
	}

	/**
	 * Clears all internal caches. Called automatically when routes or middleware are modified.
	 * @private
	 */
	private clearCaches() {
		this.methodMiddlewareCache.clear();
		this.urlCache.clear();
		this.segmentCache.clear();
		this.routeMatchCache.clear();
	}

	/**
	 * Rebuilds the trie structure from scratch. Used after route removal.
	 * @private
	 */
	private rebuildTrie() {
		// Clear all trie roots
		this.roots = {
			GET: new TrieNode(),
			POST: new TrieNode(),
			PUT: new TrieNode(),
			DELETE: new TrieNode(),
			PATCH: new TrieNode(),
			OPTIONS: new TrieNode(),
			HEAD: new TrieNode(),
		};

		// Rebuild from remaining routes
		for (const route of this.routes) {
			this.addRouteToTrie(route.method, route.path, route.handlers, route.id);
		}
	}

	/**
	 * Adds a route to the trie structure (internal method)
	 * @private
	 */
	private addRouteToTrie(method: Method, path: string, handlers: Middleware<T, B>[], routeId: string) {
		const segments = this.getPathSegments(path);
		let node = this.roots[method];
		const paramNames: string[] = [];

		for (const segment of segments) {
			if (segment === "*") {
				if (!node.wildcardChild) {
					node.wildcardChild = new TrieNode("*");
				}
				node = node.wildcardChild;
				break;
			} else if (segment.startsWith(":")) {
				const paramName = segment.slice(1);
				// Routes sharing this node may name the parameter differently, so names are kept per route
				paramNames.push(paramName);
				if (!node.paramChild) {
					node.paramChild = {
						node: new TrieNode(segment),
						name: paramName,
					};
				}
				node = node.paramChild.node;
			} else {
				if (!node.children.has(segment)) {
					node.children.set(segment, new TrieNode(segment));
				}
				node = node.children.get(segment)!;
			}
		}

		node.handlers = handlers;
		node.method = method;
		node.routeId = routeId;
		node.path = path;
		node.paramNames = paramNames;
	}

	/** Error handler function for handling uncaught errors */
	private errorHandler?: (err: Error, ctx: Context<T, B>) => Response | Promise<Response>;

	/** 404 Not Found handler function */
	private notFoundHandler?: (ctx: Context<T, B>) => Response | Promise<Response>;

	/**
	 * Sets a global error handler for the application.
	 * This handler will be called whenever an unhandled error occurs during request processing.
	 *
	 * @param handler - Function that takes an error and context, returns a Response
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * app.onError((err, ctx) => {
	 *   console.error('Application error:', err);
	 *   return ctx.json({ error: 'Internal Server Error' }, 500);
	 * });
	 * ```
	 */
	onError(handler: (err: Error, ctx: Context<T, B>) => Response | Promise<Response>): this {
		this.errorHandler = handler;
		return this;
	}

	/**
	 * Sets a custom 404 Not Found handler for the application.
	 * This handler will be called whenever a request doesn't match any registered routes.
	 *
	 * @param handler - Function that takes a context and returns a Response
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * // Simple text response
	 * app.onNotFound((ctx) => {
	 *   return ctx.text('Page not found', 404);
	 * });
	 *
	 * // JSON response with request details
	 * app.onNotFound((ctx) => {
	 *   return ctx.json({
	 *     error: 'Not Found',
	 *     path: ctx.req.url,
	 *     method: ctx.req.method
	 *   }, 404);
	 * });
	 *
	 * // HTML response with custom 404 page
	 * app.onNotFound((ctx) => {
	 *   return ctx.html(`
	 *     <!DOCTYPE html>
	 *     <html>
	 *       <head>
	 *         <title>404 - Page Not Found</title>
	 *         <style>
	 *           body { font-family: Arial, sans-serif; text-align: center; padding: 50px; }
	 *           h1 { color: #ff6b6b; }
	 *         </style>
	 *       </head>
	 *       <body>
	 *         <h1>404 - Page Not Found</h1>
	 *         <p>The page you're looking for doesn't exist.</p>
	 *         <a href="/">Go back home</a>
	 *       </body>
	 *     </html>
	 *   `, 404);
	 * });
	 * ```
	 */
	onNotFound(handler: (ctx: Context<T, B>) => Response | Promise<Response>): this {
		this.notFoundHandler = handler;
		return this;
	}

	/**
	 * Splits a path into segments and caches the result for performance.
	 *
	 * @param path - The URL path to split
	 * @returns Array of path segments (empty segments filtered out)
	 * @private
	 */
	private getPathSegments(path: string): string[] {
		let segments = this.segmentCache.get(path);
		if (segments) return segments;

		segments = path.split("/").filter(Boolean);

		// Cache with size limit
		if (this.segmentCache.size < 1000) {
			this.segmentCache.set(path, segments);
		}

		return segments;
	}

	/**
	 * Returns the path to use for the middleware static prefix pre-check.
	 * Matching ignores empty segments, so repeated slashes are collapsed here too.
	 * Otherwise "//admin" would skip "/admin/*" middleware while still reaching "/admin" routes.
	 *
	 * @param path - The request pathname
	 * @returns The pathname with repeated slashes collapsed
	 * @private
	 */
	private getPrefixCheckPath(path: string): string {
		return path.includes("//") ? "/" + this.getPathSegments(path).join("/") : path;
	}

	/**
	 * Runs an error handler so that an error it throws itself cannot escape the framework.
	 *
	 * @param handler - The error handler to run
	 * @param err - The error being handled
	 * @param ctx - The request context
	 * @returns The handler's response, or a 500 response when the handler throws
	 * @private
	 */
	private async runErrorHandler(handler: (err: Error, ctx: Context<T, B>) => Response | Promise<Response>, err: Error, ctx: Context<T, B>): Promise<Response> {
		try {
			return await handler(err, ctx);
		} catch {
			return new Response("Internal Server Error", { status: 500 });
		}
	}

	/**
	 * Parses a URL into pathname and search parameters with caching for performance.
	 * Handles both absolute and relative URLs.
	 *
	 * @param url - The URL to parse
	 * @returns Object containing pathname and optional URLSearchParams
	 * @private
	 */
	private parseUrl(url: string): { pathname: string; searchParams?: URLSearchParams } {
		// Check cache first
		const cached = this.urlCache.get(url);
		if (cached) return cached;

		// Where the path starts: after the scheme and host of an absolute URL. The host ends at the first "/", "?" or "#",
		// so a Host header with one of those in it can't move the query into the path
		let targetStart = 0;
		if (url[0] !== "/") {
			const protocolEnd = url.indexOf("://");
			if (protocolEnd !== -1) {
				targetStart = url.length;
				for (let i = protocolEnd + 3; i < url.length; i++) {
					const char = url[i];
					if (char === "/" || char === "?" || char === "#") {
						targetStart = i;
						break;
					}
				}
			}
		}

		// Deno keeps the dot segments of the request line in the URL, and so does Bun when it reports only the path
		// (the Host header is missing or malformed). Resolve them like in any other URL, so "/public/../admin"
		// can't reach a handler as it is
		if (url[targetStart] === "/" && DOT_SEGMENT.test(targetStart === 0 ? url : url.slice(targetStart))) {
			const resolved = new URL("http://localhost" + url.slice(targetStart));
			return this.parseUrl(resolved.pathname + resolved.search);
		}

		// Fast path: simple pathname-only URLs (most common case)
		if (url[0] === "/" && !url.includes("?") && !url.includes("#")) {
			const result = { pathname: url, searchParams: undefined };
			if (this.urlCache.size < 2000) {
				this.urlCache.set(url, result);
			}
			return result;
		}

		// Find query string start
		const queryStart = url.indexOf("?", targetStart);
		const hashStart = url.indexOf("#", targetStart);

		// Determine pathname end (before query or hash)
		let pathnameEnd = url.length;
		if (queryStart !== -1) pathnameEnd = Math.min(pathnameEnd, queryStart);
		if (hashStart !== -1) pathnameEnd = Math.min(pathnameEnd, hashStart);

		// Extract pathname: from the end of the host of an absolute URL, or the start of a relative one
		const pathname = (targetStart === 0 || url[targetStart] === "/" ? url.slice(targetStart, pathnameEnd) : "") || "/";

		// Extract and parse search params only if present
		let searchParams: URLSearchParams | undefined;
		if (queryStart !== -1) {
			const queryEnd = hashStart !== -1 ? hashStart : url.length;
			const queryString = url.slice(queryStart + 1, queryEnd);
			if (queryString.length > 0) {
				searchParams = new URLSearchParams(queryString);
			}
		}

		const result = { pathname, searchParams };

		// Cache with LRU eviction when at capacity
		if (this.urlCache.size >= 2000) {
			// Remove oldest entry (first key in Map)
			const firstKey = this.urlCache.keys().next().value;
			if (firstKey !== undefined) this.urlCache.delete(firstKey);
		}
		this.urlCache.set(url, result);

		return result;
	}

	/**
	 * Registers middleware that will run for matching requests.
	 * Middleware can be global, path-specific, or method and path specific.
	 *
	 * @param args - Variable arguments for different middleware registration patterns:
	 *   - `[handler]` - Global middleware that runs for all requests
	 *   - `[path, handler]` - Path-specific middleware. Paths match like routes: `/admin` matches only
	 *     `/admin`, while `/admin/*` matches `/admin` and every path below it
	 *   - `[method, path, handler]` - Method and path-specific middleware
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * // Global middleware
	 * app.use(async (ctx, next) => {
	 *   console.log(`${ctx.req.method} ${ctx.req.url}`);
	 *   return next();
	 * });
	 *
	 * // Path-specific middleware: '/api/*' covers /api and every route below it,
	 * // while '/api' alone would only match /api itself
	 * app.use('/api/*', async (ctx, next) => {
	 *   ctx.set('apiVersion', '1.0');
	 *   return next();
	 * });
	 *
	 * // Method and path-specific middleware (only POST /users)
	 * app.use('POST', '/users', async (ctx, next) => {
	 *   // Validate request body
	 *   return next();
	 * });
	 * ```
	 */
	use(...args: [Middleware<T, B>] | [string, Middleware<T, B>] | [Method, string, Middleware<T, B>]): this {
		this.addMiddleware(...args);
		return this;
	}

	/**
	 * Removes middleware by its ID.
	 *
	 * @param id - The middleware ID returned from the use() method
	 * @returns true if middleware was found and removed, false otherwise
	 *
	 * @example
	 * ```typescript
	 * const middlewareId = app.addMiddleware('/api/*', authMiddleware);
	 *
	 * // Later remove it
	 * const removed = app.removeMiddleware(middlewareId);
	 * console.log(removed ? 'Middleware removed' : 'Middleware not found');
	 * ```
	 */
	removeMiddleware(id: string): boolean {
		const initialLength = this.middlewares.length;
		this.middlewares = this.middlewares.filter((mw) => mw.id !== id);

		if (this.middlewares.length !== initialLength) {
			this.clearCaches();
			return true;
		}
		return false;
	}

	/**
	 * Removes all middleware matching the given criteria.
	 *
	 * @param criteria - Object with optional method and/or path to match
	 * @returns Number of middleware items removed
	 *
	 * @example
	 * ```typescript
	 * // Remove all middleware registered with exactly this path pattern
	 * const removed = app.removeMiddlewareBy({ path: '/api/*' });
	 *
	 * // Remove all POST middleware
	 * app.removeMiddlewareBy({ method: 'POST' });
	 *
	 * // Remove specific method and path combination
	 * app.removeMiddlewareBy({ method: 'GET', path: '/users' });
	 * ```
	 */
	removeMiddlewareBy(criteria: { method?: Method; path?: string }): number {
		const initialLength = this.middlewares.length;

		if (!criteria.method && !criteria.path) return 0;

		this.middlewares = this.middlewares.filter((mw) => {
			if (criteria.method && mw.method !== criteria.method) return true;
			if (criteria.path && mw.path !== criteria.path) return true;
			return false;
		});

		const removedCount = initialLength - this.middlewares.length;
		if (removedCount > 0) {
			this.clearCaches();
		}
		return removedCount;
	}

	/**
	 * Adds middleware using the specified pattern and returns an ID for later removal.
	 * This is an alternative to use() that returns an ID instead of the Web instance.
	 *
	 * @param args - Variable arguments for different middleware registration patterns
	 * @returns The middleware ID for later removal
	 *
	 * @example
	 * ```typescript
	 * // Global middleware
	 * const globalId = app.addMiddleware(async (ctx, next) => {
	 *   console.log(`${ctx.req.method} ${ctx.req.url}`);
	 *   return next();
	 * });
	 *
	 * // Path-specific middleware for /api and every route below it
	 * const pathId = app.addMiddleware('/api/*', async (ctx, next) => {
	 *   ctx.set('apiVersion', '1.0');
	 *   return next();
	 * });
	 *
	 * // Remove middleware later
	 * app.removeMiddleware(globalId);
	 * ```
	 */
	addMiddleware(...args: [Middleware<T, B>] | [string, Middleware<T, B>] | [Method, string, Middleware<T, B>]): string {
		this.clearCaches();
		const id = this.generateId();

		if (args.length === 1) {
			const [handler] = args;
			this.middlewares.push({
				id,
				match: () => ({ matched: true, params: {} }),
				handler,
			});
		} else if (args.length === 2) {
			const [path, handler] = args;
			const segments = this.getPathSegments(path);
			const match = this.getCachedMatcher(path, segments);
			this.middlewares.push({
				id,
				path,
				pathPrefix: getStaticPrefix(path),
				match: (url) => match(this.getPathSegments(url)),
				handler,
			});
		} else {
			const [method, path, handler] = args;
			const segments = this.getPathSegments(path);
			const match = this.getCachedMatcher(path, segments);
			this.middlewares.push({
				id,
				method,
				path,
				pathPrefix: getStaticPrefix(path),
				match: (url) => match(this.getPathSegments(url)),
				handler,
			});
		}
		return id;
	}

	/**
	 * Gets all registered middleware with their IDs and metadata.
	 *
	 * @returns Array of middleware information objects
	 *
	 * @example
	 * ```typescript
	 * const middlewares = app.getMiddlewares();
	 * middlewares.forEach(mw => {
	 *   console.log(`ID: ${mw.id}, Method: ${mw.method || 'ALL'}, Path: ${mw.path || 'ALL'}`);
	 * });
	 * ```
	 */
	getMiddlewares(): Array<{ id: string; method?: Method; path?: string }> {
		return this.middlewares.map((mw) => ({
			id: mw.id,
			method: mw.method,
			path: mw.path,
		}));
	}

	/**
	 * Gets or creates a cached matcher function for the given path pattern
	 * @private
	 */
	private getCachedMatcher(path: string, segments: string[]): (urlSegments: string[]) => MatchResult {
		let matcher = this.matcherCache.get(path);
		if (!matcher) {
			matcher = createPathMatcherSegments(segments);
			this.matcherCache.set(path, matcher);
		}
		return matcher;
	}

	/**
	 * Adds a route with the specified method, path, and handlers to the trie structure.
	 *
	 * @param method - HTTP method (GET, POST, etc.)
	 * @param path - URL path pattern (supports :param and * wildcards)
	 * @param handlers - One or more middleware handlers for this route
	 * @returns The route ID for later removal
	 *
	 * @example
	 * ```typescript
	 * const routeId = app.addRoute('GET', '/users/:id', async (ctx) => {
	 *   return ctx.json({ id: ctx.params.id });
	 * });
	 *
	 * // Remove it later
	 * app.removeRoute(routeId);
	 * ```
	 */
	addRoute(method: Method, path: string, ...handlers: Middleware<T, B>[]): string {
		this.clearCaches();
		const id = this.generateId();

		this.addRouteToTrie(method, path, handlers, id);

		// Automatically register OPTIONS route for CORS if not already present
		const hasOptionsRoute = this.routes.some((route) => route.method === "OPTIONS" && route.path === path);
		if (method !== "OPTIONS" && !hasOptionsRoute) {
			const optionsId = this.generateId();
			this.addRouteToTrie(
				"OPTIONS",
				path,
				[
					async (ctx) => {
						const response = new Response(null, { status: 204 });
						// CORS headers will be added by the CORS middleware
						return response;
					},
				],
				optionsId,
			);
		}

		const matcher = this.getCachedMatcher(path, this.getPathSegments(path));
		this.routes.push({
			id,
			method,
			path,
			handlers,
			match: (url) => matcher(this.getPathSegments(url)),
		});

		return id;
	}

	/**
	 * Removes a route by its ID.
	 *
	 * @param id - The route ID returned from route registration methods
	 * @returns true if route was found and removed, false otherwise
	 *
	 * @example
	 * ```typescript
	 * const routeId = app.get('/users/:id', getUserHandler);
	 *
	 * // Later remove it
	 * const removed = app.removeRoute(routeId);
	 * console.log(removed ? 'Route removed' : 'Route not found');
	 * ```
	 */
	removeRoute(id: string): boolean {
		const initialLength = this.routes.length;
		this.routes = this.routes.filter((route) => route.id !== id);

		if (this.routes.length !== initialLength) {
			this.clearCaches();
			this.rebuildTrie();
			return true;
		}
		return false;
	}

	/**
	 * Removes all routes matching the given criteria.
	 *
	 * @param criteria - Object with optional method and/or path to match
	 * @returns Number of routes removed
	 *
	 * @example
	 * ```typescript
	 * // Remove all routes for a specific path
	 * const removed = app.removeRoutesBy({ path: '/users/:id' });
	 *
	 * // Remove all GET routes
	 * app.removeRoutesBy({ method: 'GET' });
	 *
	 * // Remove specific method and path combination
	 * app.removeRoutesBy({ method: 'POST', path: '/users' });
	 * ```
	 */
	removeRoutesBy(criteria: { method?: Method; path?: string }): number {
		const initialLength = this.routes.length;

		if (!criteria.method && !criteria.path) return 0;

		this.routes = this.routes.filter((route) => {
			if (criteria.method && route.method !== criteria.method) return true;
			if (criteria.path && route.path !== criteria.path) return true;
			return false;
		});

		const removedCount = initialLength - this.routes.length;
		if (removedCount > 0) {
			this.clearCaches();
			this.rebuildTrie();
		}
		return removedCount;
	}

	/**
	 * Gets all registered routes with their IDs and metadata.
	 *
	 * @returns Array of route information objects
	 *
	 * @example
	 * ```typescript
	 * const routes = app.getRoutes();
	 * routes.forEach(route => {
	 *   console.log(`ID: ${route.id}, ${route.method} ${route.path}`);
	 * });
	 * ```
	 */
	getRoutes(): Array<{ id: string; method: Method; path: string }> {
		return this.routes.map((route) => ({
			id: route.id,
			method: route.method,
			path: route.path,
		}));
	}

	/**
	 * Removes all routes and middleware, effectively resetting the application.
	 *
	 * @example
	 * ```typescript
	 * // Clear everything and start fresh
	 * app.clear();
	 *
	 * // Now add new routes
	 * app.get('/', handler);
	 * ```
	 */
	clear(): void {
		this.routes = [];
		this.middlewares = [];
		this.clearCaches();
		this.rebuildTrie();
	}

	/**
	 * Matches a method and path against the trie structure to find handlers and extract parameters.
	 *
	 * @param method - HTTP method to match
	 * @param path - URL path to match
	 * @returns Object with handlers and params if matched, null otherwise
	 *
	 * @example
	 * ```typescript
	 * const match = app.match('GET', '/users/123');
	 * if (match) {
	 *   console.log(match.params.id); // "123"
	 * }
	 * ```
	 */
	match(method: Method, path: string): RouteMatch<T, B> | null {
		const result = this.matchRoute(method, path);
		return result && result.params !== EMPTY_PARAMS ? { ...result, params: { ...result.params } } : result;
	}

	/**
	 * Finds the route for a method and path, using the route match cache.
	 * The returned object may be shared with other requests, so it must not be handed to handlers.
	 *
	 * @param method - HTTP method to match
	 * @param path - URL path to match
	 * @returns The cached or newly built match, or null when nothing matched
	 * @private
	 */
	private matchRoute(method: Method, path: string): RouteMatch<T, B> | null {
		const cacheKey = `${method}:${path}`;
		const cached = this.routeMatchCache.get(cacheKey);
		if (cached !== undefined) return cached;

		// Any token is a valid method name for some runtimes, also "constructor", so only the tree's own entries count
		if (!Object.hasOwn(this.roots, method)) return null;
		const root = this.roots[method];

		const segments = this.getPathSegments(path);
		if (segments.length === 0) {
			// Root path "/", also covered by a "/*" route (like "/*" middleware)
			const result = root.handlers
				? { handlers: root.handlers, params: EMPTY_PARAMS, route: root.path }
				: root.wildcardChild?.handlers
					? { handlers: root.wildcardChild.handlers, params: { "*": "" }, route: root.wildcardChild.path }
					: null;
			if (this.routeMatchCache.size < 500) {
				this.routeMatchCache.set(cacheKey, result);
			}
			return result;
		}

		const values: string[] = [];
		let wildcard: string | undefined;
		let node = root;
		let i = 0;
		let fallback: { target: TrieNode<T, B>; valueCount: number; index: number } | undefined;

		while (node && i < segments.length) {
			const segment = segments[i];

			if (node.wildcardChild?.handlers) {
				fallback = { target: node.wildcardChild, valueCount: values.length, index: i };
			}

			// Try static child first (most common case). A percent-encoded spelling names the same segment,
			// so "/files/%73ecret" is the route "/files/secret" and not a value for "/files/:name"
			const staticChild = node.children.get(segment!) ?? (segment!.includes("%") ? node.children.get(decodeSegment(segment!)) : undefined);
			if (staticChild) {
				node = staticChild;
				i++;
				continue;
			}

			// Try param child
			if (node.paramChild) {
				values.push(decodeSegment(segment!));
				node = node.paramChild.node;
				i++;
				continue;
			}

			// Try wildcard child
			if (node.wildcardChild) {
				wildcard = segments.slice(i).join("/");
				node = node.wildcardChild;
				break;
			}

			return this.matchFallback(cacheKey, segments, values, fallback);
		}

		// Check if we've consumed all segments or hit a wildcard
		if (i === segments.length || node.segment === "*") {
			if (node.handlers) {
				const result = { handlers: node.handlers, params: this.buildParams(node, values, wildcard), route: node.path };

				if (this.routeMatchCache.size < 500) {
					this.routeMatchCache.set(cacheKey, result);
				}
				return result;
			}

			// A trailing wildcard also matches nothing after it ("/admin/*" covers "/admin"), like middleware paths
			if (i === segments.length && node.wildcardChild?.handlers) {
				const target = node.wildcardChild;
				const result = { handlers: target.handlers, params: this.buildParams(target, values, ""), route: target.path };

				if (this.routeMatchCache.size < 500) {
					this.routeMatchCache.set(cacheKey, result);
				}
				return result;
			}
		}

		return this.matchFallback(cacheKey, segments, values, fallback);
	}

	/**
	 * Resolves a request with the deepest wildcard route seen while walking the trie, when no exact route matched.
	 *
	 * @param cacheKey - The route match cache key for this request
	 * @param segments - The request path segments
	 * @param values - The parameter values collected so far
	 * @param fallback - The deepest wildcard node seen, with its parameter count and segment index
	 * @returns The matched handlers and parameters, or null when there is no fallback
	 * @private
	 */
	private matchFallback(
		cacheKey: string,
		segments: string[],
		values: string[],
		fallback: { target: TrieNode<T, B>; valueCount: number; index: number } | undefined,
	): RouteMatch<T, B> | null {
		const result = fallback
			? {
					handlers: fallback.target.handlers!,
					params: this.buildParams(fallback.target, values.slice(0, fallback.valueCount), segments.slice(fallback.index).join("/")),
					route: fallback.target.path,
				}
			: null;
		if (this.routeMatchCache.size < 500) {
			this.routeMatchCache.set(cacheKey, result);
		}
		return result;
	}

	/**
	 * Names the captured parameter values with the parameter names of the matched route.
	 * @private
	 */
	private buildParams(node: TrieNode<T, B>, values: string[], wildcard: string | undefined): Record<string, string> {
		if (values.length === 0 && wildcard === undefined) return EMPTY_PARAMS;

		const params: Record<string, string> = {};
		const names = node.paramNames ?? [];
		for (let i = 0; i < values.length; i++) {
			params[names[i]!] = values[i]!;
		}
		if (wildcard !== undefined) params["*"] = wildcard;
		return params;
	}

	/**
	 * Gets cached middleware that applies to a specific HTTP method.
	 *
	 * @param method - HTTP method to filter middleware for
	 * @returns Array of middleware routes that apply to the method
	 * @private
	 */
	private getMethodMiddlewares(method: Method): MiddlewareRoute<T, B>[] {
		if (this.methodMiddlewareCache.has(method)) {
			return this.methodMiddlewareCache.get(method)!;
		}

		const result = this.middlewares.filter((mw) => {
			if (mw.method && mw.method !== method) return false;
			return true;
		});

		// Some runtimes accept any token as a method, so only the known ones are remembered
		if (Object.hasOwn(this.roots, method)) {
			this.methodMiddlewareCache.set(method, result);
		}
		return result;
	}

	/**
	 * Creates a scoped sub-application that inherits middleware and routes with a path prefix.
	 * Useful for organizing routes and creating modular applications.
	 *
	 * @param path - Base path for the scope
	 * @param callback - Function that receives the scoped app instance to configure
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * app.scope('/api/v1', (api) => {
	 *   api.get('/users', async (ctx) => {
	 *     return ctx.json(await getUsers());
	 *   });
	 *
	 *   api.post('/users', async (ctx) => {
	 *     const user = await ctx.body<User>();
	 *     return ctx.json(await createUser(user));
	 *   });
	 * });
	 * // Routes will be available at /api/v1/users
	 * ```
	 */
	scope(path: string, callback: (scopeApp: this) => void): this {
		const scopedApp = new (this.constructor as any)() as this;
		callback(scopedApp);

		this.route(path, scopedApp);
		return this;
	}

	/**
	 * Mounts a sub-application at the specified path prefix.
	 * All routes from the sub-application will be prefixed with the given path.
	 *
	 * @param prefix - Path prefix to mount the sub-application at
	 * @param subApp - Web instance to mount
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * const adminApp = new Web();
	 * adminApp.get('/dashboard', handler);
	 *
	 * app.route('/admin', adminApp);
	 * // Dashboard will be available at /admin/dashboard
	 * ```
	 */
	route(prefix: string, subApp: this): this {
		const baseSegments = this.getPathSegments(prefix);
		// Matched like a route, so parameters and wildcards in the prefix also work for the sub-app's middleware
		const matchPrefix = createPathMatcherSegments([...baseSegments, "*"]);
		const wildcardPrefix = baseSegments.includes("*");

		for (const mw of subApp.middlewares) {
			const originalMatch = mw.match;
			const prefixedMatch = (url: string): MatchResult => {
				const urlSegments = this.getPathSegments(url);
				const base = matchPrefix(urlSegments);
				if (!base.matched) return base;

				// Routes ignore everything after a wildcard, so the middleware covers all of it too
				if (wildcardPrefix) return base;

				const result = originalMatch("/" + urlSegments.slice(baseSegments.length).join("/"));
				if (!result.matched) return result;

				delete base.params["*"];
				return { matched: true, params: { ...base.params, ...result.params } };
			};

			// Joined with a slash like route paths, so "admin/*" under "/api" is "/api/admin/*" and not "/apiadmin/*"
			const path = mw.path === undefined ? prefix : joinPaths(prefix, mw.path);
			this.middlewares.push({
				...mw,
				id: this.generateId(), // Generate new ID for the parent app
				match: prefixedMatch,
				path,
				pathPrefix: getStaticPrefix(path),
			});
		}

		for (const route of subApp.routes) {
			const newPath = joinPaths(prefix, route.path);
			this.addRoute(route.method, newPath, ...route.handlers);
		}
		return this;
	}

	/**
	 * Registers a GET route handler.
	 *
	 * @param path - URL path pattern (supports :param and * wildcards)
	 * @param handlers - One or more middleware handlers
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * app.get('/users/:id', async (ctx) => {
	 *   const user = await getUserById(ctx.params.id);
	 *   return ctx.json(user);
	 * });
	 * ```
	 */
	get(path: string, ...handlers: Middleware<T, B>[]): this {
		this.addRoute("GET", path, ...handlers);
		return this;
	}

	/**
	 * Registers a POST route handler.
	 *
	 * @param path - URL path pattern
	 * @param handlers - One or more middleware handlers
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * app.post('/users', async (ctx) => {
	 *   const userData = await ctx.body<CreateUserRequest>();
	 *   const user = await createUser(userData);
	 *   return ctx.json(user, 201);
	 * });
	 * ```
	 */
	post(path: string, ...handlers: Middleware<T, B>[]): this {
		this.addRoute("POST", path, ...handlers);
		return this;
	}

	/**
	 * Registers a PUT route handler for complete resource updates.
	 * PUT is typically used when you want to replace an entire resource.
	 *
	 * @param path - URL path pattern
	 * @param handlers - One or more middleware handlers
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * // Basic PUT route
	 * app.put('/users/:id', async (ctx) => {
	 *   const userData = await ctx.body<User>();
	 *   const updatedUser = await replaceUser(ctx.params.id, userData);
	 *   return ctx.json(updatedUser);
	 * });
	 *
	 * // PUT with optimistic concurrency control
	 * app.put('/documents/:id',
	 *   async (ctx) => {
	 *     const doc = await ctx.body<Document>();
	 *     if (ctx.req.headers.get('If-Match') !== doc.version) {
	 *       return ctx.json({ error: 'Version mismatch' }, 412);
	 *     }
	 *     const savedDoc = await saveDocument(doc);
	 *     return ctx.json(savedDoc);
	 *   }
	 * );
	 * ```
	 */
	put(path: string, ...handlers: Middleware<T, B>[]): this {
		this.addRoute("PUT", path, ...handlers);
		return this;
	}

	/**
	 * Registers a DELETE route handler.
	 *
	 * @param path - URL path pattern
	 * @param handlers - One or more middleware handlers
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * app.delete('/users/:id', async (ctx) => {
	 *   await deleteUser(ctx.params.id);
	 *   return new Response(null, { status: 204 });
	 * });
	 * ```
	 */
	delete(path: string, ...handlers: Middleware<T, B>[]): this {
		this.addRoute("DELETE", path, ...handlers);
		return this;
	}

	/**
	 * Registers a PATCH route handler for partial updates to resources.
	 * PATCH is typically used when you want to update only specific fields of a resource.
	 *
	 * @param path - URL path pattern (supports :param and * wildcards)
	 * @param handlers - One or more middleware handlers
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * // Basic PATCH route
	 * app.patch('/users/:id', async (ctx) => {
	 *   const updates = await ctx.body<Partial<User>>();
	 *   const updatedUser = await updateUser(ctx.params.id, updates);
	 *   return ctx.json(updatedUser);
	 * });
	 *
	 * // PATCH with validation middleware
	 * app.patch('/articles/:id',
	 *   validateArticleUpdate, // middleware that validates the patch body
	 *   async (ctx) => {
	 *     const updates = ctx.get('validatedUpdates');
	 *     const article = await updateArticle(ctx.params.id, updates);
	 *     return ctx.json(article);
	 *   }
	 * );
	 * ```
	 */
	patch(path: string, ...handlers: Middleware<T, B>[]): this {
		this.addRoute("PATCH", path, ...handlers);
		return this;
	}

	/**
	 * Registers an OPTIONS route handler for CORS preflight requests.
	 * OPTIONS requests are typically used to determine what HTTP methods
	 * are supported for a given endpoint.
	 *
	 * @param path - URL path pattern
	 * @param handlers - One or more middleware handlers
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * // Basic OPTIONS handler
	 * app.options('/users', (ctx) => {
	 *   return new Response(null, {
	 *     headers: {
	 *       'Allow': 'GET, POST, OPTIONS',
	 *       'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
	 *       'Access-Control-Allow-Headers': 'Content-Type'
	 *     }
	 *   });
	 * });
	 *
	 * // Automatic CORS handling
	 * app.options('*', (ctx) => {
	 *   return new Response(null, {
	 *     headers: {
	 *       'Access-Control-Allow-Origin': '*',
	 *       'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
	 *       'Access-Control-Allow-Headers': 'Content-Type, Authorization'
	 *     }
	 *   });
	 * });
	 * ```
	 */
	options(path: string, ...handlers: Middleware<T, B>[]): this {
		this.addRoute("OPTIONS", path, ...handlers);
		return this;
	}

	/**
	 * Registers a HEAD route handler.
	 * HEAD responses automatically strip the response body while preserving headers and status.
	 *
	 * @param path - URL path pattern
	 * @param handlers - One or more middleware handlers
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * app.head('/users/:id', async (ctx) => {
	 *   const exists = await userExists(ctx.params.id);
	 *   return exists ? new Response() : new Response(null, { status: 404 });
	 * });
	 * ```
	 */
	head(path: string, ...handlers: Middleware<T, B>[]): this {
		this.addRoute(
			"HEAD",
			path,
			...handlers.map((handler) => async (ctx: Context<T, B>, next: Next) => {
				const res = await handler(ctx, next);
				if (res instanceof Response) {
					// Strip the body for HEAD requests
					return new Response(null, {
						status: res.status,
						headers: res.headers,
					});
				}
				return res;
			}),
		);
		return this;
	}

	/**
	 * Collects the middleware that applies to a path, in registration order, followed by the route's own handlers.
	 *
	 * @param method - The HTTP method
	 * @param path - The request pathname
	 * @param routeParams - Parameters of the matched route
	 * @param handlers - Handlers of the matched route
	 * @returns The chain to run and the parameters for its context
	 * @private
	 */
	private buildChain(
		method: Method,
		path: string,
		routeParams: Record<string, string>,
		handlers: Middleware<T, B>[],
	): { chain: Middleware<T, B>[]; params: Record<string, string> } {
		const chain: Middleware<T, B>[] = [];
		const ownParams: Record<string, string>[] = [];
		const prefixCheckPath = this.getPrefixCheckPath(path);
		// The decoded spelling of the path, worked out only when a middleware does not match the path as it was sent
		let decodedPath: string | null | undefined = path.includes("%") ? null : undefined;

		let params = routeParams;
		let conflicts: Set<string> | undefined;

		for (const mw of this.getMethodMiddlewares(method)) {
			// Skip expensive match() call if path doesn't start with middleware's static prefix
			let result = !mw.pathPrefix || prefixCheckPath.startsWith(mw.pathPrefix) ? mw.match(path) : undefined;

			// "/users/%61dmin" reaches "/users/:name" as "admin", so it must not avoid the middleware of "/users/admin"
			if (!result?.matched && decodedPath !== undefined) {
				decodedPath ??= this.getPrefixCheckPath("/" + this.getPathSegments(path).map(decodeSegment).join("/"));
				if (!mw.pathPrefix || decodedPath.startsWith(mw.pathPrefix)) {
					result = mw.match(decodedPath);
				}
			}
			if (!result?.matched) continue;

			for (const name in result.params) {
				const value = result.params[name]!;
				if (params === routeParams) params = { ...routeParams };
				if (params[name] !== undefined && params[name] !== value) (conflicts ??= new Set()).add(name);
				params[name] = value;
			}

			chain.push(mw.handler);
			ownParams.push(result.params);
		}

		chain.push(...handlers);

		if (conflicts) {
			// The same name has different values, such as ":id" in middleware for "/orgs/:id/*" and in the route
			// "/orgs/:orgId/users/:id". Everyone gets the value from their own path
			for (let i = 0; i < chain.length; i++) {
				const own: Record<string, string> = {};
				for (const name of conflicts) {
					const value = ownParams[i]?.[name] ?? routeParams[name];
					if (value !== undefined) own[name] = value;
				}
				chain[i] = withParams(chain[i]!, own);
			}
		}

		return { chain, params };
	}

	/**
	 * Runs middleware and handlers one after another. Each one only runs when the one before it calls next().
	 *
	 * @param chain - The middleware and handlers to run
	 * @param ctx - The request context
	 * @returns The response, or undefined when nothing returned one
	 * @private
	 */
	private async runChain(chain: Middleware<T, B>[], ctx: Context<T, B>): Promise<Response | undefined> {
		let currentIndex = 0;
		let response: Response | undefined;

		const dispatch = async (): Promise<Response | void> => {
			if (currentIndex >= chain.length) {
				return;
			}

			const result = await chain[currentIndex++]!(ctx, dispatch);

			// Store the response if one was returned
			if (result instanceof Response) {
				response = result;
			}

			return result;
		};

		await dispatch();
		return response;
	}

	/**
	 * Creates a context object for the current request with helper methods.
	 *
	 * @param req - The incoming Request object
	 * @param params - URL parameters extracted from the path
	 * @param parsedUrl - Pre-parsed URL components
	 * @param clientIp - Optional client IP address
	 * @param env - Optional environment-specific bindings or variables (e.g., Cloudflare environment)
	 * @returns Context object with request data and helper methods
	 * @private
	 */
	private createContext(
		req: Request,
		params: Record<string, string>,
		parsedUrl: { pathname: string; searchParams?: URLSearchParams },
		clientIp?: string,
		env?: B,
		route?: string,
	): Context<T, B> {
		// Initialize response headers storage
		const responseHeaders = new Headers();

		// Pre-allocate state object
		const state = {} as T;

		const ctx: Context<T, B> = {
			req,
			params,
			route,
			state,
			env: env ?? ({} as B),
			clientIp,
			header: (name: string, value: string) => {
				responseHeaders.set(name, value);
			},
			set: (key: keyof T, value: T[keyof T]) => {
				state[key] = value;
			},
			get: (key) => state[key],
			redirect: (url: string, status = 302) => {
				responseHeaders.set("Location", url);
				return new Response(null, {
					status,
					headers: responseHeaders,
				});
			},
			body: async <U>(): Promise<U> => {
				if (!req.body) return {} as U;
				const type = mediaType(req.headers.get("content-type"));
				if (type === "application/x-www-form-urlencoded") {
					const formData = await req.formData();
					return Object.fromEntries(formData.entries()) as U;
				}
				return type === "application/json" || type.endsWith("+json") ? (req.json() as Promise<U>) : ({} as U);
			},
			json: (data: unknown, status = 200, headers?: Record<string, string>) => {
				const allHeaders = headers ? new Headers(responseHeaders) : responseHeaders;
				allHeaders.set("Content-Type", "application/json");
				if (headers) {
					Object.entries(headers).forEach(([name, value]) => {
						allHeaders.set(name, value);
					});
				}
				return new Response(NULL_BODY_STATUS.has(status) ? null : JSON.stringify(data), {
					status,
					headers: allHeaders,
				});
			},
			text: (data: string | null | undefined, status = 200, headers?: Record<string, string>) => {
				const allHeaders = headers ? new Headers(responseHeaders) : responseHeaders;
				allHeaders.set("Content-Type", "text/plain");
				if (headers) {
					Object.entries(headers).forEach(([name, value]) => {
						allHeaders.set(name, value);
					});
				}
				return new Response(NULL_BODY_STATUS.has(status) ? null : data, {
					status,
					headers: allHeaders,
				});
			},
			html: (html: string | null | undefined, status = 200, headers?: Record<string, string>) => {
				const allHeaders = headers ? new Headers(responseHeaders) : responseHeaders;
				allHeaders.set("Content-Type", "text/html; charset=utf-8");
				if (headers) {
					Object.entries(headers).forEach(([name, value]) => {
						allHeaders.set(name, value);
					});
				}
				return new Response(NULL_BODY_STATUS.has(status) ? null : html, {
					status,
					headers: allHeaders,
				});
			},
			query: queryReader(parsedUrl.searchParams),
		};

		return ctx;
	}

	/**
	 * Creates a 404 Not Found response using the custom handler if set.
	 * @private
	 */
	private async createNotFoundResponse(
		req: Request,
		parsedUrl: { pathname: string; searchParams?: URLSearchParams },
		clientIp?: string,
		env?: B,
	): Promise<Response> {
		if (this.notFoundHandler) {
			// Create a minimal context for the 404 handler
			const ctx = this.createContext(req, EMPTY_PARAMS, parsedUrl, clientIp, env);
			return this.notFoundHandler(ctx);
		}
		return new Response("Not Found", { status: 404 });
	}

	/**
	 * Main request handler that processes incoming requests through the middleware chain and route handlers.
	 * This method implements several optimization paths for different scenarios:
	 * - Ultra-fast path: no middleware, single handler
	 * - Fast path: no middleware, several handlers
	 * - Full path: includes middleware processing
	 *
	 * @param req - The incoming Request object
	 * @returns Promise that resolves to a Response object
	 *
	 * @example
	 * ```typescript
	 * // Use with a server
	 * const server = Bun.serve({
	 *   port: 3000,
	 *   fetch: app.handle,
	 * });
	 *
	 * // Or with other runtimes
	 * addEventListener('fetch', (event) => {
	 *   event.respondWith(app.handle(event.request));
	 * });
	 * ```
	 */
	handle(req: Request): Promise<Response> {
		return this.handleWithIp(req);
	}

	/**
	 * Internal handler that processes requests with a known client IP.
	 * This is the common implementation used by both runtime-specific handlers.
	 *
	 * @param req - The incoming Request object
	 * @param clientIp - The client IP address (optional)
	 * @returns Promise that resolves to a Response object
	 *
	 * @internal
	 */
	private async handleWithIp(req: Request, clientIp?: string, env?: B): Promise<Response> {
		const method = req.method as Method;
		const parsedUrl = this.parseUrl(req.url);
		const path = parsedUrl.pathname;

		let activeCtx: Context<T, B> | undefined;
		try {
			// Match route first
			const matched = this.match(method, path);
			if (!matched && this.middlewares.length === 0) {
				return await this.createNotFoundResponse(req, parsedUrl, clientIp, env);
			}

			// Ultra-fast path: no middlewares, single handler
			if (matched && this.middlewares.length === 0 && matched.handlers?.length === 1) {
				const ctx = this.createContext(req, matched.params, parsedUrl, clientIp, env, matched.route);
				activeCtx = ctx;
				const result = await matched.handlers[0](ctx, async () => {});
				return result instanceof Response ? result : new Response("No response returned by handler", { status: 500 });
			}

			// Fast path: no middlewares, several handlers
			if (matched && this.middlewares.length === 0) {
				const ctx = this.createContext(req, matched.params, parsedUrl, clientIp, env, matched.route);
				activeCtx = ctx;

				const response = await this.runChain(matched.handlers ?? [], ctx);
				return response ?? new Response("No response returned by handler", { status: 500 });
			}

			// Full path with middleware processing
			const handlers = matched?.handlers ?? [];
			const { chain, params } = this.buildChain(method, path, matched?.params ?? EMPTY_PARAMS, handlers);

			// If there are no handlers at all (neither middleware nor route handlers)
			if (chain.length === 0) {
				return await this.createNotFoundResponse(req, parsedUrl, clientIp, env);
			}

			// Create context once
			const ctx = this.createContext(req, params, parsedUrl, clientIp, env, matched?.route);
			activeCtx = ctx;

			// Without a route, the middleware of the path still run, so authentication, IP rules, rate limits and
			// logging also cover what the not found handler serves. That handler answers at the end of the chain
			if (handlers.length === 0) {
				chain.push((ctx) => (this.notFoundHandler ? this.notFoundHandler(ctx) : new Response("Not Found", { status: 404 })));
			}

			const response = await this.runChain(chain, ctx);
			return response ?? new Response("No response returned by handler", { status: 500 });
		} catch (err) {
			if (this.errorHandler) {
				// We need to create a minimal context for error handling
				const errorCtx: Context<T, B> = {
					req,
					params: EMPTY_PARAMS,
					state: activeCtx?.state ?? ({} as T),
					env: env || ({} as B),
					clientIp: activeCtx?.clientIp ?? clientIp,
					// Minimal implementations for error handling
					text: (data, status = 500) => new Response(data, { status }),
					json: (data, status = 500) =>
						new Response(JSON.stringify(data), {
							status,
							headers: new Headers({ "Content-Type": "application/json" }),
						}),
					html: (html, status = 500) =>
						new Response(html, {
							status,
							headers: new Headers({ "Content-Type": "text/html; charset=utf-8" }),
						}),
					query: queryReader(parsedUrl.searchParams),
					body: async () => ({}) as any,
					header: () => {},
					set: () => {},
					get: () => undefined as any,
					redirect: () => new Response(null, { status: 302 }),
				};
				return this.runErrorHandler(this.errorHandler, err as Error, errorCtx);
			}
			return new Response("Internal Server Error", { status: 500 });
		}
	}

	/**
	 * Runs the middleware and the route's own handlers for a WebSocket upgrade request, like for any HTTP request.
	 * They can prepare the connection (like ipExtract setting the client IP) or refuse the
	 * upgrade by returning a response instead of calling next() (authentication, rate limits, ...).
	 * The route's last handler refuses it only with an error status (400 or higher, except 426 Upgrade Required).
	 * Reaching the end of the chain means the upgrade may proceed, next() then resolves to a 101 response.
	 *
	 * @param req - The incoming Request object
	 * @param directIp - The direct connection IP from Bun
	 * @returns The data to attach to the WebSocket, or the response to send instead of upgrading
	 * @private
	 */
	private async processWebSocketUpgrade(req: Request, directIp?: string): Promise<{ data: WebSocketData } | { response: Response }> {
		const method = "GET" as Method; // WebSocket upgrades are always GET
		const parsedUrl = this.parseUrl(req.url);
		const path = parsedUrl.pathname;

		// Match route to get params
		const matched = this.match(method, path);
		const params = matched?.params || {};

		// Middleware that apply to this path in registration order, then the route's own handlers
		const { chain, params: chainParams } = this.buildChain(method, path, params, matched?.handlers ?? []);
		const ctx = this.createContext(req, chainParams, parsedUrl, directIp, undefined, matched?.route);

		// The last handler of a route answers plain HTTP requests, so for an upgrade it may return anything but an error
		const endpoint = matched?.handlers?.length ? chain.length - 1 : chain.length;

		const accept = () => new Response(null, { status: 101 });
		const refuses = (result: unknown): result is Response => result instanceof Response && result.status >= 400 && result.status !== 426;

		let reachedUpgrade = false;
		let refusal: Response | undefined;
		let index = 0;
		const dispatch = async (): Promise<Response | void> => {
			const current = index++;
			if (current < endpoint) return chain[current]!(ctx, dispatch);

			if (current === endpoint && current < chain.length) {
				const result = await chain[current]!(ctx, async () => accept());
				if (refuses(result)) {
					refusal = result;
					return result;
				}
			}
			if (!refusal) reachedUpgrade = true;
			return accept();
		};

		try {
			const result = await dispatch();

			// Also refused when a middleware answers with an error after next()
			if (!reachedUpgrade || refuses(result)) {
				const response = result instanceof Response ? result : refusal;
				return { response: response ?? new Response("No response returned by middleware", { status: 500 }) };
			}
		} catch (err) {
			// Refuse the upgrade rather than skip a failing middleware (it may be the one doing authentication)
			if (this.errorHandler) {
				return { response: await this.runErrorHandler(this.errorHandler, err as Error, ctx) };
			}
			return { response: new Response("Internal Server Error", { status: 500 }) };
		}

		return {
			data: {
				clientIp: ctx.clientIp || directIp,
				url: path,
				params,
				query: new URLSearchParams(parsedUrl.searchParams),
			},
		};
	}

	/**
	 * Request handler optimized for Bun runtime with automatic IP extraction.
	 * Uses Bun's server request info for reliable client IP detection.
	 * For WebSocket upgrades, runs middleware (like ipExtract) before upgrading
	 * to ensure the real client IP is available via ws.data.clientIp.
	 *
	 * @param req - The incoming Request object
	 * @param server - Bun server instance
	 * @returns Promise that resolves to a Response object
	 *
	 * @example
	 * ```typescript
	 * Bun.serve({
	 *   port: 3000,
	 *   hostname: 'localhost',
	 *   fetch: app.handleBun
	 * });
	 * ```
	 */
	async handleBun(req: Request, server: unknown): Promise<Response> {
		// Extract client IP from Bun's server object
		const directIp = (server as any)?.requestIP?.(req)?.address;

		// Check if this is a WebSocket upgrade request (the header value is case-insensitive)
		if (this.bunWebSocket && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
			// Run middleware first: they can refuse the upgrade or prepare its data (like the client IP)
			const upgrade = await this.processWebSocketUpgrade(req, directIp);
			if ("response" in upgrade) {
				return upgrade.response;
			}

			// Try to upgrade to WebSocket with the extracted data
			const bunServer = server as BunServerInstance;
			if (bunServer.upgrade(req, { data: upgrade.data })) {
				// Return empty response to indicate upgrade was handled
				return new Response(null, { status: 101 });
			}
		}

		return this.handleWithIp(req, directIp);
	}
	/**
	 * Request handler optimized for Deno runtime with automatic IP extraction.
	 * Uses Deno's ServeHandlerInfo for reliable client IP detection.
	 *
	 * @param req - The incoming Request object
	 * @param info - Deno.ServeHandlerInfo instance for accessing runtime-specific features
	 * @returns Promise that resolves to a Response object
	 *
	 * @example
	 * ```typescript
	 * Deno.serve({
	 *     port: 3000
	 *   },
	 *   (req, info) => app.handleDeno(req, info)
	 * );
	 * ```
	 */
	async handleDeno(req: Request, info: unknown): Promise<Response> {
		// Deno builds the request URL from the Host header as it was sent. With a "/" or "?" in it,
		// the URL would name another path than the request line that a proxy in front has checked
		const host = req.headers.get("host");
		if (host && !HOST.test(host)) {
			return new Response("Bad Request", { status: 400 });
		}

		// Extract client IP from Deno's ServeHandlerInfo
		const clientIp = (info as any)?.remoteAddr?.hostname;
		return this.handleWithIp(req, clientIp);
	}

	/**
	 * Request handler optimized for Cloudflare Workers or Pages Functions.
	 * Automatically extracts the client IP from the "CF-Connecting-IP" header.
	 *
	 * @param req - The incoming Request object from Cloudflare
	 * @param env - Cloudflare environment bindings (type parameter B)
	 * @param ctx - Optional execution context (used for async operations like waitUntil)
	 * @returns Promise that resolves to a Response object
	 *
	 * @example
	 * ```ts
	 * export default {
	 *   fetch: app.handleCloudflare
	 * };
	 * ```
	 */
	async handleCloudflare(req: Request, env?: unknown, ctx?: unknown): Promise<Response> {
		const clientIp = req.headers.get("CF-Connecting-IP") || undefined;
		return this.handleWithIp(req, clientIp, env as B);
	}

	/**
	 * Request handler for Node.js that handles both request and response.
	 * Automatically converts between Node.js and Web APIs and extracts client IP.
	 *
	 * @param nodeReq - Node.js IncomingMessage object
	 * @param nodeRes - Node.js ServerResponse object
	 * @returns Promise that resolves when response is sent
	 *
	 * @example
	 * ```typescript
	 * import { createServer } from "http";
	 *
	 * createServer((req, res) => app.handleNode(req, res)).listen(3000);
	 * ```
	 */
	async handleNode(nodeReq: unknown, nodeRes: unknown): Promise<void> {
		const req = nodeReq as any;
		const res = nodeRes as any;
		let body: NodeBody | null = null;

		try {
			// Extract client IP from Node.js request
			const clientIp: string | undefined = req.socket?.remoteAddress;

			const protocol = req.socket?.encrypted ? "https" : "http";
			const host = typeof req.headers.host === "string" && HOST.test(req.headers.host) ? req.headers.host : "localhost";
			const url = `${protocol}://${host}${nodeRequestTarget(req.url)}`;

			const headers = new Headers();
			for (const [key, value] of Object.entries(req.headers)) {
				if (value) {
					if (Array.isArray(value)) {
						value.forEach((v) => headers.append(key, v));
					} else {
						headers.set(key, value as string);
					}
				}
			}

			const hasBody =
				req.method !== "GET" &&
				req.method !== "HEAD" &&
				(req.headers["transfer-encoding"] !== undefined || (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0"));
			body = hasBody ? nodeBodyStream(req) : null;

			const webRequest = new Request(url, {
				method: req.method,
				headers,
				body: body?.stream ?? null,
				// @ts-ignore - Node.js doesn't have duplex, but it's safe to ignore
				duplex: "half",
			});

			const response = await this.handleWithIp(webRequest, clientIp);

			const responseHeaders: Record<string, string | string[]> = {};
			response.headers.forEach((value, key) => {
				if (key !== "set-cookie") responseHeaders[key] = value;
			});
			const cookies = response.headers.getSetCookie();
			if (cookies.length > 0) responseHeaders["set-cookie"] = cookies;

			res.writeHead(response.status, responseHeaders);

			if (response.body) {
				await writeNodeBody(response.body, res);
			}

			res.end();
		} catch (error) {
			// Handle errors
			if (!res.headersSent) {
				res.writeHead(500, { "Content-Type": "text/plain" });
			}
			res.end("Internal Server Error");
		} finally {
			body?.discard();
		}
	}

	/**
	 * Starts a server with automatic runtime detection.
	 * Automatically selects the appropriate server implementation based on the runtime environment.
	 *
	 * @param {ListenOptions} options - Server configuration options
	 * @returns {Promise<Server>} Promise that resolves to a Server instance
	 * @throws {Error} If the runtime is not supported
	 *
	 * @example
	 * ```typescript
	 * // Basic usage with default options
	 * const server = await app.listen({ port: 3000 });
	 * console.log(`Server running on ${server.runtime} at http://localhost:${server.port}`);
	 *
	 * // With startup callback
	 * await app.listen({
	 *   port: 8080,
	 *   hostname: '0.0.0.0',
	 *   onListen: ({ port, hostname, runtime }) => {
	 *     console.log(`${runtime} server running at http://${hostname}:${port}`);
	 *   }
	 * });
	 *
	 * // With HTTPS in Node.js
	 * await app.listen({
	 *   port: 443,
	 *   node: {
	 *     https: true,
	 *     key: fs.readFileSync('./key.pem'),
	 *     cert: fs.readFileSync('./cert.pem')
	 *   }
	 * });
	 *
	 * // With TLS in Deno
	 * await app.listen({
	 *   port: 443,
	 *   deno: {
	 *     key: './key.pem',
	 *     cert: './cert.pem'
	 *   }
	 * });
	 *
	 * // With TLS in Bun
	 * await app.listen({
	 *   port: 443,
	 *   bun: {
	 *     tls: {
	 *       key: Bun.file('./key.pem'),
	 *       cert: Bun.file('./cert.pem')
	 *     }
	 *   }
	 * });
	 *
	 * // With HTTP/2 and HTTP/3 in Bun (experimental, Bun 1.4+)
	 * await app.listen({
	 *   port: 443,
	 *   bun: {
	 *     tls: {
	 *       key: Bun.file('./key.pem'),
	 *       cert: Bun.file('./cert.pem')
	 *     },
	 *     http2: true, // negotiated with ALPN on the same TCP port
	 *     http3: true  // also listen on UDP/443
	 *   }
	 * });
	 *
	 * // Gracefully stop the server
	 * await server.stop();
	 * ```
	 */
	async listen(options: ListenOptions = {}): Promise<Server> {
		const { port = 3000, hostname = "localhost", onListen, node: nodeOptions = {}, deno: denoOptions = {}, bun: bunOptions = {} } = options;

		// Detect runtime and start appropriate server
		if (Runtime.isBun) {
			// Bun runtime
			const bunGlobal = globalThis as any;
			const serverConfig: Record<string, any> = {
				port,
				hostname,
				fetch: this.handleBun.bind(this),
				...bunOptions,
			};

			// Add WebSocket configuration if provided
			if (this.bunWebSocket) {
				serverConfig.websocket = this.bunWebSocket;
			}

			const bunServer = bunGlobal.Bun.serve(serverConfig) as BunServerInstance;

			const server: Server = {
				port: bunServer.port,
				hostname: bunServer.hostname || hostname,
				runtime: "bun",
				instance: bunServer,

				publish: (topic: string, data: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, compress?: boolean): number => {
					return bunServer.publish(topic, data, compress);
				},

				get pendingRequests(): number {
					return bunServer.pendingRequests;
				},

				get pendingWebSockets(): number {
					return bunServer.pendingWebSockets;
				},

				subscriberCount: (topic: string): number => {
					return bunServer.subscriberCount(topic);
				},

				stop: async (): Promise<void> => {
					bunServer.stop();
				},
			};

			if (onListen) {
				onListen({
					port: server.port,
					hostname: server.hostname,
					runtime: server.runtime,
				});
			}

			return server;
		} else if (Runtime.isDeno) {
			// Deno runtime
			const denoGlobal = globalThis as any;
			const serverConfig: Record<string, any> = {
				port,
				hostname,
				...denoOptions,
			};

			const handler = (req: Request, info: unknown): Promise<Response> => {
				return this.handleDeno(req, info);
			};

			const denoServer = denoGlobal.Deno.serve(serverConfig, handler) as DenoServerInstance;

			const server: Server = {
				port: denoServer.addr?.port ?? port,
				hostname,
				runtime: "deno",
				instance: denoServer,

				publish: (topic: string, data: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, compress?: boolean): number => {
					return 0;
				},

				get pendingRequests(): number {
					return 0;
				},

				get pendingWebSockets(): number {
					return 0;
				},

				subscriberCount: (topic: string): number => {
					return 0;
				},

				stop: async (): Promise<void> => {
					await denoServer.shutdown();
				},
			};

			if (onListen) {
				onListen({
					port: server.port,
					hostname: server.hostname,
					runtime: server.runtime,
				});
			}

			return server;
		} else if (Runtime.isCloudflareWorkers) {
			const server: Server = {
				port,
				hostname,
				runtime: "cloudflare-workers",
				instance: null as any, // No actual server instance in Workers

				publish: (topic: string, data: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, compress?: boolean): number => {
					return 0;
				},

				get pendingRequests(): number {
					return 0;
				},

				get pendingWebSockets(): number {
					return 0;
				},

				subscriberCount: (topic: string): number => {
					return 0;
				},

				stop: async (): Promise<void> => {
					// Not for Cloudflare Workers
				},
			};

			if (onListen) {
				onListen({
					port: server.port,
					hostname: server.hostname,
					runtime: server.runtime,
				});
			}

			return server;
		} else if (Runtime.isNode) {
			// Node.js runtime
			const module: "http" | "https" = nodeOptions.https ? "https" : "http";
			const { createServer } = await import(module);

			let nodeServer: NodeServerInstance;

			const requestHandler = (req: any, res: any): void => {
				this.handleNode(req, res).catch((err: Error) => {
					if (!res.headersSent) {
						res.writeHead(500, { "Content-Type": "text/plain" });
						res.end("Internal Server Error");
					}
				});
			};

			if (nodeOptions.https) {
				// HTTPS server
				const httpsOptions: Record<string, any> = {
					key: nodeOptions.key,
					cert: nodeOptions.cert,
				};
				nodeServer = (createServer as any)(httpsOptions, requestHandler) as NodeServerInstance;
			} else {
				// HTTP server
				nodeServer = createServer(requestHandler) as NodeServerInstance;
			}

			// Start listening
			await new Promise<void>((resolve, reject) => {
				const errorHandler = (err: Error): void => {
					reject(err);
				};

				nodeServer.on("error", errorHandler);

				nodeServer.listen(port, hostname, () => {
					nodeServer.off("error", errorHandler);
					resolve();
				});
			});

			const address = nodeServer.address?.();
			const server: Server = {
				port: typeof address === "object" && address !== null ? address.port : port,
				hostname,
				runtime: "node",
				instance: nodeServer,

				publish: (topic: string, data: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, compress?: boolean): number => {
					return 0;
				},

				get pendingRequests(): number {
					return 0;
				},

				get pendingWebSockets(): number {
					return 0;
				},

				subscriberCount: (topic: string): number => {
					return 0;
				},

				stop: async (): Promise<void> => {
					return new Promise<void>((resolve, reject) => {
						nodeServer.close((err?: Error) => {
							if (err) {
								reject(err);
							} else {
								resolve();
							}
						});
					});
				},
			};

			if (onListen) {
				onListen({
					port: server.port,
					hostname: server.hostname,
					runtime: server.runtime,
				});
			}

			return server;
		} else {
			throw new Error(`Unsupported runtime. This framework supports Bun, Deno, Node.js and Cloudflare Workers.`);
		}
	}

	/**
	 * Sets up WebSocket handlers for Bun runtime.
	 * This method must be called before starting the server with listen().
	 *
	 * Middleware matching the upgrade request runs first: a middleware that responds instead of
	 * calling next() (e.g. bearerAuth with a missing token), or throws, refuses the upgrade.
	 *
	 * The WebSocket handlers receive typed data via ws.data that includes:
	 * - clientIp: The real client IP extracted by middleware (like ipExtract)
	 * - url: The original request URL pathname
	 * - params: URL parameters extracted from the route
	 * - query: Query parameters from the upgrade request
	 *
	 * @param handlers - WebSocket handler configuration
	 * @returns The Web instance for method chaining
	 *
	 * @example
	 * ```typescript
	 * // Use ipExtract middleware to get real client IP behind proxies
	 * app.use(ipExtract("cloudflare"));
	 *
	 * app.websocket({
	 *   idleTimeout: 120,
	 *   maxPayloadLength: 1024 * 1024,
	 *   open(ws) {
	 *     // Access the real client IP (extracted by ipExtract middleware)
	 *     const clientIp = ws.data.clientIp;
	 *     console.log(`Client connected from: ${clientIp}`);
	 *
	 *     // Access URL params (e.g., from /ws/room/:roomId)
	 *     const roomId = ws.data.params.roomId;
	 *
	 *     // Access query params
	 *     const token = ws.data.query.get('token');
	 *
	 *     ws.subscribe('prices');
	 *   },
	 *   message(ws, message) {
	 *     console.log(`Message from ${ws.data.clientIp}: ${message}`);
	 *   },
	 *   close(ws) {
	 *     ws.unsubscribe('prices');
	 *   }
	 * });
	 *
	 * // WebSocket route with parameters
	 * app.get('/ws/room/:roomId', (ctx) => {
	 *   if (ctx.req.headers.get('upgrade') === 'websocket') {
	 *     return new Response(null, { status: 101 });
	 *   }
	 *   return ctx.text('WebSocket endpoint');
	 * });
	 * ```
	 */
	websocket<D extends Record<string, unknown> = Record<string, unknown>>(handlers: BunWebSocketHandler<D>): this {
		this.bunWebSocket = handlers as BunWebSocketHandler;
		return this;
	}
}

/**
 * Extracts the static prefix from a path pattern by finding the longest initial segment
 * that doesn't contain parameters (:) or wildcards (*). Used for quick middleware filtering.
 *
 * @param path - The path pattern to analyze (e.g., "/users/:id/profile")
 * @returns The static prefix (e.g., "/users") or "/" if no static prefix exists
 *
 * @example
 * ```typescript
 * getStaticPrefix("/users/:id/profile"); // "/users"
 * getStaticPrefix("/static/*"); // "/static"
 * getStaticPrefix("/:param/items"); // "/"
 * ```
 */
function getStaticPrefix(path: string): string {
	if (!path || path === "/") return "/";

	const segments = path.split("/").filter(Boolean);
	const staticSegments: string[] = [];

	for (const segment of segments) {
		if (segment.startsWith(":") || segment === "*") {
			break;
		}
		staticSegments.push(segment);
	}

	return staticSegments.length > 0 ? "/" + staticSegments.join("/") : "/";
}

/**
 * Creates a path matching function that checks if URL segments match a route pattern.
 * The matcher handles parameters (:) and wildcards (*) and extracts parameter values.
 *
 * @param segments - The route pattern segments to match against (e.g., ["users", ":id"])
 * @returns A function that takes URL segments and returns a match result with parameters
 *
 * @example
 * ```typescript
 * const matcher = createPathMatcherSegments(["users", ":id"]);
 * const result = matcher(["users", "123"]);
 * // Returns { matched: true, params: { id: "123" } }
 * ```
 */
function createPathMatcherSegments(patternSegments: string[]): (urlSegments: string[]) => MatchResult {
	// Like the route trie, "*" matches everything from its position on and later segments are ignored
	const wildcardIndex = patternSegments.indexOf("*");
	const segments = wildcardIndex === -1 ? patternSegments : patternSegments.slice(0, wildcardIndex + 1);
	const segmentCount = segments.length;
	const hasWildcard = segments[segmentCount - 1] === "*";

	// Pre-calculate parameter positions and names for faster matching
	const paramPositions: Array<{ index: number; name: string }> = [];
	for (let i = 0; i < segmentCount; i++) {
		if (segments[i].startsWith(":")) {
			paramPositions.push({ index: i, name: segments[i].slice(1) });
		}
	}

	const hasParams = paramPositions.length > 0;

	return (urlSegments: string[]): MatchResult => {
		// Quick length check for non-wildcard routes
		if (!hasWildcard && urlSegments.length !== segmentCount) {
			return { matched: false, params: {} };
		}

		// Wildcard routes must have at least as many segments
		if (hasWildcard && urlSegments.length < segmentCount - 1) {
			return { matched: false, params: {} };
		}

		// Fast path for routes without parameters
		if (!hasParams && !hasWildcard) {
			for (let i = 0; i < segmentCount; i++) {
				if (segments[i] !== urlSegments[i]) {
					return { matched: false, params: {} };
				}
			}
			return { matched: true, params: {} };
		}

		// Match with parameter extraction
		const params: Record<string, string> = {};

		for (let i = 0; i < segmentCount; i++) {
			const seg = segments[i];
			const part = urlSegments[i];

			if (seg === "*") {
				params["*"] = urlSegments.slice(i).join("/");
				return { matched: true, params };
			}

			if (seg.startsWith(":")) {
				if (!part) return { matched: false, params: {} };
				params[seg.slice(1)] = decodeSegment(part);
			} else if (seg !== part) {
				return { matched: false, params: {} };
			}
		}

		const matched = urlSegments.length === segmentCount;
		return {
			matched,
			params: matched ? params : {},
		};
	};
}

/**
 * Joins multiple path segments into a single path, ensuring proper slashes between them.
 * Removes leading/trailing slashes from individual segments before joining.
 *
 * @param paths - Path segments to join (e.g., ["api", "v1", "users"])
 * @returns Joined path with single slashes (e.g., "/api/v1/users")
 *
 * @example
 * ```typescript
 * joinPaths("/api/", "/v1", "users/"); // "/api/v1/users"
 * joinPaths("", "users", ":id"); // "/users/:id"
 * ```
 */
function joinPaths(...paths: string[]) {
	let result = "/";
	for (let i = 0; i < paths.length; i++) {
		const p = paths[i];
		if (p && p !== "/") {
			// Trim slashes efficiently
			let start = 0;
			let end = p.length;
			if (p[0] === "/") start++;
			if (p[end - 1] === "/") end--;

			if (end > start) {
				if (result !== "/") result += "/";
				result += p.slice(start, end);
			}
		}
	}
	return result;
}

export type * from "./types.ts";
