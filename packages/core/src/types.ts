/**
 * Middleware function type that processes requests and can return responses.
 * Middleware functions receive a context object and a next function to call the next middleware in the chain.
 *
 * @template T - The type of the context state object
 * @param ctx - Context object containing request data and helper methods
 * @param next - Function to call the next middleware in the chain
 * @returns Response object, Promise resolving to Response, or void to continue to next middleware
 *
 * @example
 * ```typescript
 * const authMiddleware: Middleware<{ user: User }> = async (ctx, next) => {
 *   const token = ctx.req.headers.get('authorization');
 *   if (!token) {
 *     return ctx.json({ error: 'Unauthorized' }, 401);
 *   }
 *
 *   const user = await verifyToken(token);
 *   ctx.set('user', user);
 *   return next(); // Continue to next middleware/handler and pass its response back
 * };
 * ```
 */
export type Middleware<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> = (
	ctx: Context<T, B>,
	next: Next,
) => Response | Promise<Response | void>;

/**
 * Function type for calling the next middleware in the chain.
 * Returns a Promise that resolves to a Response or void.
 *
 * @returns Promise that resolves when the next middleware completes
 *
 * @example
 * ```typescript
 * const loggingMiddleware: Middleware = async (ctx, next) => {
 *   console.log(`${ctx.req.method} ${ctx.req.url} - Started`);
 *   const startTime = Date.now();
 *
 *   const response = await next(); // Call next middleware
 *
 *   const duration = Date.now() - startTime;
 *   console.log(`${ctx.req.method} ${ctx.req.url} - Completed in ${duration}ms`);
 *   return response; // Always return the response so earlier middleware receives it
 * };
 * ```
 */
export type Next = () => Promise<Response | void>;

/**
 * Interface representing a node in the trie data structure used for efficient route matching.
 * Each node can have static children, parameter children, or wildcard children.
 *
 * @template T - The type of the context state object
 *
 * @example
 * ```typescript
 * // Internal structure for route '/users/:id/posts'
 * // Root -> 'users' (static) -> ':id' (param) -> 'posts' (static)
 * ```
 */
export interface TrieNode<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> {
	/** Map of static path segments to their corresponding child nodes */
	children: Map<string, TrieNode<T, B>>;
	/** Parameter child node for capturing dynamic segments (e.g., ':id') */
	paramChild?: TrieNode<T, B>;
	/** Name of the parameter without the ':' prefix */
	paramName?: string;
	/** Wildcard child node for matching remaining path segments ('*') */
	wildcardChild?: TrieNode<T, B>;
	/** Array of middleware handlers to execute when this node represents a complete route */
	handlers?: Middleware<T, B>[];
}

/**
 * HTTP methods supported by the framework.
 *
 * @example
 * ```typescript
 * const method: Method = 'GET';
 * app.addRoute(method, '/users', handler);
 * ```
 */
export type Method = "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "OPTIONS" | "HEAD";

/**
 * Result of attempting to match a URL path against a route pattern.
 *
 * @example
 * ```typescript
 * const result: MatchResult = {
 *   matched: true,
 *   params: { id: '123', category: 'electronics' }
 * };
 * ```
 */
export type MatchResult = {
	matched: boolean;
	params: Record<string, string>;
};

/**
 * Route found by `app.match()` for a method and path.
 *
 * @example
 * ```typescript
 * const match = app.match('GET', '/users/123');
 * // { handlers: [...], params: { id: '123' }, route: '/users/:id' }
 * ```
 */
export type RouteMatch<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> = {
	/** Handlers of the matched route */
	handlers?: Middleware<T, B>[];
	/** URL parameters extracted from the path */
	params: Record<string, string>;
	/** Path pattern the route was registered with (e.g., '/users/:id') */
	route?: string;
};

/**
 * Internal representation of middleware with matching logic.
 * Used to determine which middleware should run for a given request.
 *
 * @template T - The type of the context state object
 */
export type MiddlewareRoute<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> = {
	/** Optional HTTP method this middleware applies to */
	method?: Method;
	/** Optional path pattern this middleware applies to */
	path?: string;
	/** Static prefix of the path for optimization */
	pathPrefix?: string;
	/** Function to determine if this middleware matches a given URL */
	match: (url: string) => MatchResult;
	/** The middleware handler function */
	handler: Middleware<T, B>;
};

/**
 * Context object passed to middleware and route handlers containing request data and helper methods.
 * The context provides a convenient API for handling common web operations like parsing request bodies,
 * setting response headers, and managing application state.
 *
 * @template T - The type of the context state object for sharing data between middleware
 *
 * @example
 * ```typescript
 * interface AppState {
 *   user: User;
 *   requestId: string;
 * }
 *
 * const handler: Middleware<AppState> = async (ctx) => {
 *   // Access request data
 *   const userId = ctx.params.id;
 *   const query = ctx.query();
 *
 *   // Parse request body
 *   const body = await ctx.body<CreateUserRequest>();
 *
 *   // Set state
 *   ctx.set('requestId', generateId());
 *
 *   // Return response
 *   return ctx.json({ success: true });
 * };
 * ```
 */
export interface Context<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> {
	/** The original Request object */
	req: Request;
	/** Optional Response object (for advanced use cases) */
	res?: Response;
	/** Object containing URL parameters extracted from the route path */
	params: Record<string, string>;
	/**
	 * Path pattern of the matched route as it was registered (e.g., '/users/:id'), including any `route()` or `scope()` prefix.
	 * Useful for grouping metrics, logs or rate limits by route without the unbounded values of the real path.
	 * Undefined in the not found and error handlers.
	 */
	route?: string;
	/** Application state object for sharing data between middleware */
	state: T;
	/** Only present in Cloudflare Workers */
	env: B;
	/** Client IP address, populated by web server or `ip-extract` middleware */
	clientIp?: string;
	/**
	 * Returns a plain text response.
	 *
	 * @param body - Text content for the response body
	 * @param status - HTTP status code (default: 200)
	 * @param headers - Additional headers to include
	 * @returns Response object with text content
	 *
	 * @example
	 * ```typescript
	 * return ctx.text('Hello World');
	 * return ctx.text('Not Found', 404);
	 * return ctx.text('Created', 201, { 'X-Custom': 'value' });
	 * ```
	 */
	text: (body: string | null | undefined, status?: number, headers?: Record<string, string>) => Response;
	/**
	 * Context method to send a JSON response with proper headers.
	 *
	 * @param data - Data to be serialized as JSON
	 * @param status - HTTP status code (default: 200)
	 * @param headers - Additional headers to include
	 * @returns {Response} Configured Response object
	 *
	 * @example
	 * ```typescript
	 * // Basic response
	 * return ctx.json({ message: 'Success' });
	 *
	 * // With status code
	 * return ctx.json({ error: 'Not found' }, 404);
	 *
	 * // With custom headers
	 * return ctx.json(
	 *   { data },
	 *   200,
	 *   { 'Cache-Control': 'max-age=3600' }
	 * );
	 *
	 * // With TypeScript type safety
	 * return ctx.json<ApiResponse<User>>({
	 *   status: 'success',
	 *   data: user
	 * });
	 * ```
	 */
	json: (data: unknown, status?: number, headers?: Record<string, string>) => Response;
	/**
	 * Returns an HTML response.
	 *
	 * @param html - HTML content for the response body
	 * @param status - HTTP status code (default: 200)
	 * @param headers - Additional headers to include
	 * @returns Response object with HTML content
	 *
	 * @example
	 * ```typescript
	 * return ctx.html('<h1>Welcome</h1>');
	 * return ctx.html('<h1>Error</h1>', 500);
	 * return ctx.html(template, 200, { 'X-Frame-Options': 'DENY' });
	 * ```
	 */
	html: (html: string | null | undefined, status?: number, headers?: Record<string, string>) => Response;
	/**
	 * Returns the URL search parameters as a URLSearchParams object.
	 *
	 * @returns URLSearchParams object for accessing query parameters
	 *
	 * @example
	 * ```typescript
	 * // For URL: /users?page=2&limit=10
	 * const query = ctx.query();
	 * const page = query.get('page'); // '2'
	 * const limit = query.get('limit'); // '10'
	 * ```
	 */
	query: () => URLSearchParams;
	/**
	 * Context method to parse and return the request body.
	 * Parses JSON when the media type is application/json or ends in +json,
	 * and form fields when it is application/x-www-form-urlencoded.
	 * Any other media type returns an empty object.
	 *
	 * @template U - Type of the expected response body
	 * @returns {Promise<U>} Parsed request body
	 *
	 * @example
	 * ```typescript
	 * // Basic usage
	 * const user = await ctx.body<User>();
	 *
	 * // With error handling
	 * try {
	 *   const data = await ctx.body<CreateUserRequest>();
	 * } catch (err) {
	 *   return ctx.json({ error: 'Invalid JSON' }, 400);
	 * }
	 *
	 * // With validation
	 * const raw = await ctx.body<unknown>();
	 * const valid = userSchema.parse(raw);
	 * ```
	 */
	body: <U>() => Promise<U>;
	/**
	 * Sets a response header.
	 *
	 * @param name - Header name
	 * @param value - Header value
	 *
	 * @example
	 * ```typescript
	 * ctx.header('Cache-Control', 'no-cache');
	 * ctx.header('X-Request-ID', generateId());
	 * ```
	 */
	header: (name: string, value: string) => void;
	/**
	 * Sets a value in the context state.
	 *
	 * @param key - State key
	 * @param value - State value
	 *
	 * @example
	 * ```typescript
	 * ctx.set('user', authenticatedUser);
	 * ctx.set('requestId', crypto.randomUUID());
	 * ```
	 */
	set: <K extends keyof T>(key: K, value: T[K]) => void;
	/**
	 * Gets a value from the context state.
	 *
	 * @param key - State key
	 * @returns The value from state, or undefined if not set
	 *
	 * @example
	 * ```typescript
	 * const user = ctx.get('user');
	 * const requestId = ctx.get('requestId');
	 * ```
	 */
	get: <K extends keyof T>(key: K) => T[K];
	/**
	 * Returns a redirect response.
	 *
	 * @param url - URL to redirect to
	 * @param status - HTTP status code for redirect (default: 302)
	 * @returns Response object with redirect headers
	 *
	 * @example
	 * ```typescript
	 * return ctx.redirect('/login');
	 * return ctx.redirect('https://example.com', 301);
	 * ```
	 */
	redirect: (url: string, status?: number) => Response;
}

/**
 * Internal representation of a route with its matching logic and handlers.
 *
 * @template T - The type of the context state object
 */
export interface Route<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> {
	/** HTTP method for this route */
	method: Method;
	/** Path pattern for this route */
	path: string;
	/** Function to match URLs against this route pattern */
	match: (url: string) => { matched: boolean; params: Record<string, string> };
	/** Array of middleware handlers for this route */
	handlers: Middleware<T, B>[];
}

/**
 * Server instance returned by the listen method.
 * Provides a unified interface for controlling servers across different runtimes.
 */
export interface Server {
	/** The port number the server is listening on */
	port: number;
	/** The hostname/IP address the server is bound to */
	hostname: string;
	/** The runtime name ('bun', 'deno', 'node' or 'cloudflare-workers') */
	runtime: "bun" | "deno" | "node" | "cloudflare-workers";
	/**
	 * Stops the server gracefully.
	 * @returns {Promise<void>} Promise that resolves when the server is fully stopped
	 */
	stop(): Promise<void>;
	/** The underlying runtime-specific server instance */
	instance: unknown;

	/** Publish data to all subscribers of a topic (Bun only) */
	publish(topic: string, data: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, compress?: boolean): number;

	/** Get number of pending HTTP requests (Bun only) */
	readonly pendingRequests: number;

	/** Get number of active WebSocket connections (Bun only) */
	readonly pendingWebSockets: number;

	/** Get number of subscribers for a topic (Bun only) */
	subscriberCount(topic: string): number;
}

/**
 * Node's `Buffer` when its type definitions are loaded (Bun, Node.js), otherwise `Uint8Array` (Deno).
 * `Buffer` extends `Uint8Array`, so code written against `Uint8Array` works on every runtime.
 */
export type BufferLike = typeof globalThis extends { Buffer: { alloc(...args: any[]): infer B } } ? B : Uint8Array;

/**
 * Node.js specific server options for HTTP/HTTPS configuration.
 */
export interface NodeServerOptions {
	/**
	 * Enable HTTPS server instead of HTTP.
	 * @default false
	 */
	https?: boolean;
	/**
	 * TLS private key for HTTPS server.
	 * Required when https is true.
	 */
	key?: string | Uint8Array;
	/**
	 * TLS certificate for HTTPS server.
	 * Required when https is true.
	 */
	cert?: string | Uint8Array;
}

/**
 * Deno specific server options.
 */
export interface DenoServerOptions {
	/** TLS private key file path or content */
	key?: string;
	/** TLS certificate file path or content */
	cert?: string;
	/**
	 * Application-Layer Protocol Negotiation protocols.
	 * @example ['h2', 'http/1.1']
	 */
	alpnProtocols?: string[];
}

/**
 * A file reference returned by `Bun.file()`.
 *
 * Matches `Bun.BunFile` structurally so these types don't depend on Bun's type definitions
 * when used from Node.js or Deno. Plain `Blob`s are excluded because Bun rejects them for TLS.
 */
export interface BunFileLike extends Blob {
	/** Whether the file exists on disk */
	exists(): Promise<boolean>;
}

/**
 * Bun specific TLS configuration.
 */
export interface BunTlsOptions {
	/** TLS private key */
	key?: string | Uint8Array | BunFileLike | Array<string | Uint8Array | BunFileLike>;
	/** TLS certificate */
	cert?: string | Uint8Array | BunFileLike | Array<string | Uint8Array | BunFileLike>;
	/** TLS certificate authority */
	ca?: string | Uint8Array | BunFileLike | Array<string | Uint8Array | BunFileLike>;
	/** Passphrase for the private key */
	passphrase?: string;
	/** Diffie-Hellman parameters */
	dhParamsFile?: string;
	/** Minimum TLS version */
	secureOptions?: number;
}

/**
 * Bun specific server options.
 */
export interface BunServerOptions {
	/** TLS configuration for HTTPS */
	tls?: BunTlsOptions;
	/**
	 * Maximum allowed request body size in bytes.
	 * @default 128 * 1024 * 1024 (128MB)
	 */
	maxRequestBodySize?: number;
	/** WebSocket handler configuration */
	websocket?: BunWebSocketHandler;
	/** Server name for the Server header */
	serverName?: string;
	/** Set the `SO_REUSEPORT` flag so multiple processes can bind to the same port */
	reusePort?: boolean;
	/**
	 * Also serve HTTP/2 on the same port (experimental, Bun 1.4+).
	 * With `tls`, clients offering "h2" via ALPN get HTTP/2 and everyone else HTTP/1.1.
	 * Without `tls`, connections that open with the HTTP/2 preface (prior knowledge) get HTTP/2.
	 * WebSockets are not supported over HTTP/2 (They keep working over HTTP/1.1).
	 * @default false
	 */
	http2?: boolean;
	/**
	 * Also listen for HTTP/3 (QUIC) on UDP of the same port (experimental, Bun 1.4+). Requires `tls`.
	 * Responses advertise it with an `Alt-Svc` header so browsers upgrade on their own.
	 * WebSockets are not supported over HTTP/3 (They keep working over HTTP/1.1).
	 * @default false
	 */
	http3?: boolean;
	/**
	 * Serve HTTP/1.1. Set to `false` together with `http2` and/or `http3` to refuse HTTP/1.x clients
	 * (they receive `505 HTTP Version Not Supported`). This also disables WebSockets.
	 * @default true
	 */
	http1?: boolean;
}

/**
 * Callback function invoked when the server starts listening.
 */
export type ListenCallback = (info: {
	/** The port the server is listening on */
	port: number;
	/** The hostname the server is bound to */
	hostname: string;
	/** The runtime name */
	runtime: "bun" | "deno" | "node" | "cloudflare-workers";
}) => void;

/**
 * Configuration options for starting a server with the listen method.
 */
export interface ListenOptions {
	/**
	 * Port number to listen on.
	 * @default 3000
	 */
	port?: number;
	/**
	 * Hostname or IP address to bind to.
	 * Use '0.0.0.0' to listen on all interfaces.
	 * @default 'localhost'
	 */
	hostname?: string;
	/**
	 * Callback function invoked when the server starts successfully.
	 * Receives server information including port, hostname, and runtime.
	 */
	onListen?: ListenCallback;
	/**
	 * Node.js specific server options.
	 * Only used when running in Node.js runtime.
	 */
	node?: NodeServerOptions;
	/**
	 * Deno specific server options.
	 * Only used when running in Deno runtime.
	 */
	deno?: DenoServerOptions;
	/**
	 * Bun specific server options.
	 * Only used when running in Bun runtime.
	 */
	bun?: BunServerOptions;
}

/**
 * Type definition for Node.js HTTP/HTTPS server instance.
 * @internal
 */
export interface NodeServerInstance {
	listen(port: number, hostname: string, callback?: () => void): void;
	close(callback?: (err?: Error) => void): void;
	on(event: string, listener: (...args: any[]) => void): void;
	off(event: string, listener: (...args: any[]) => void): void;
	/** The bound address, with the port chosen by the system when port 0 was asked for */
	address?(): { port: number } | string | null;
}

/**
 * Type definition for Deno server instance.
 * @internal
 */
export interface DenoServerInstance {
	finished: Promise<void>;
	shutdown(): Promise<void>;
	/** The bound address, with the port chosen by the system when port 0 was asked for */
	addr?: { hostname: string; port: number };
}

/**
 * Type definition for Bun server instance.
 * @internal
 */
export interface BunServerInstance {
	port: number;
	hostname?: string;
	stop(): void;
	/** Upgrade a request to a WebSocket connection */
	upgrade(
		req: Request,
		options?: {
			data?: any;
			headers?: HeadersInit;
		},
	): boolean;

	/** Publish data to all subscribers of a topic */
	publish(topic: string, data: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer, compress?: boolean): number;

	/** Get number of active WebSocket connections */
	readonly pendingWebSockets: number;

	/** Get number of pending HTTP requests */
	readonly pendingRequests: number;

	/** Get number of subscribers for a topic */
	subscriberCount(topic: string): number;
}

/**
 * Data attached to WebSocket connections during upgrade.
 * Contains information extracted from the HTTP request before upgrade.
 *
 * @template D - Additional custom data type that can be passed during upgrade
 *
 * @example
 * ```typescript
 * app.websocket({
 *   open(ws) {
 *     // Access the client IP extracted by ipExtract middleware
 *     const clientIp = ws.data.clientIp;
 *     console.log(`Client connected from: ${clientIp}`);
 *
 *     // Access custom data passed during upgrade
 *     const userId = ws.data.userId;
 *   }
 * });
 * ```
 */
export interface WebSocketData<D extends Record<string, unknown> = Record<string, unknown>> {
	/**
	 * Client IP address extracted from headers by ipExtract middleware.
	 * This is the real client IP even when behind proxies like Cloudflare, nginx, etc.
	 */
	clientIp?: string;

	/**
	 * The original request URL pathname
	 */
	url: string;

	/**
	 * URL parameters extracted from the route path (e.g., :roomId)
	 */
	params: Record<string, string>;

	/**
	 * Query parameters from the upgrade request URL
	 */
	query: URLSearchParams;

	/**
	 * Custom user data passed during upgrade
	 */
	custom?: D;
}

/**
 * Binary data accepted by WebSocket send and publish methods.
 */
export type WebSocketBinaryData = ArrayBufferView | ArrayBufferLike | Blob;

/**
 * A server-side WebSocket connection in Bun.
 *
 * Mirrors Bun's `ServerWebSocket` so these types don't depend on Bun's type definitions
 * when used from Node.js or Deno. Send and publish methods return the number of bytes sent,
 * `-1` when the message was enqueued due to backpressure, or `0` when it was dropped.
 *
 * @template T - Type of `ws.data`
 */
export interface BunServerWebSocket<T = undefined> {
	/** Send a message to the client */
	send(data: string | WebSocketBinaryData, compress?: boolean): number;
	/** Send a text message to the client */
	sendText(data: string, compress?: boolean): number;
	/** Send a binary message to the client */
	sendBinary(data: WebSocketBinaryData, compress?: boolean): number;
	/** Close the connection gracefully */
	close(code?: number, reason?: string): void;
	/** Abruptly close the connection */
	terminate(): void;
	/** Send a ping frame */
	ping(data?: string | WebSocketBinaryData): number;
	/** Send a pong frame */
	pong(data?: string | WebSocketBinaryData): number;
	/** Send a message to all subscribers of a topic, excluding this connection */
	publish(topic: string, data: string | WebSocketBinaryData, compress?: boolean): number;
	/** Send a text message to all subscribers of a topic, excluding this connection */
	publishText(topic: string, data: string, compress?: boolean): number;
	/** Send a binary message to all subscribers of a topic, excluding this connection */
	publishBinary(topic: string, data: WebSocketBinaryData, compress?: boolean): number;
	/** Subscribe to a topic */
	subscribe(topic: string): boolean;
	/** Unsubscribe from a topic */
	unsubscribe(topic: string): boolean;
	/** Whether this connection is subscribed to a topic */
	isSubscribed(topic: string): boolean;
	/** Topics this connection is subscribed to */
	readonly subscriptions: string[];
	/** Batch several sends into a single system call */
	cork<U = unknown>(callback: (ws: BunServerWebSocket<U>) => U): U;
	/** IP address of the direct connection (use `data.clientIp` for the real client behind proxies) */
	readonly remoteAddress: string;
	/** Connection state: 0 connecting, 1 open, 2 closing, 3 closed */
	readonly readyState: 0 | 1 | 2 | 3;
	/** How binary messages are delivered to the `message` handler */
	binaryType?: "nodebuffer" | "arraybuffer" | "uint8array" | "blob";
	/** Data attached during the upgrade */
	data: T;
	/** Number of bytes queued but not yet sent */
	getBufferedAmount(): number;
	/** Stop reading from the socket so the client sees backpressure, returns false if there is no socket to pause */
	pause(): boolean;
	/** Start reading from the socket again after `pause()`, returns false if there is no socket to resume */
	resume(): boolean;
	/** Whether reading is currently paused via `pause()` */
	readonly isPaused: boolean;
}

/**
 * WebSocket handler configuration for Bun runtime.
 * Handlers receive a BunServerWebSocket with typed data containing clientIp and request info.
 *
 * @template D - Type of custom data attached to WebSocket connections
 *
 * @example
 * ```typescript
 * // Basic usage with clientIp
 * app.websocket({
 *   open(ws) {
 *     console.log(`Client connected from: ${ws.data.clientIp}`);
 *     ws.subscribe("chat");
 *   },
 *   message(ws, message) {
 *     console.log(`Message from ${ws.data.clientIp}: ${message}`);
 *   }
 * });
 *
 * // With custom data
 * interface MyData {
 *   userId: string;
 *   role: 'admin' | 'user';
 * }
 *
 * app.websocket<MyData>({
 *   open(ws) {
 *     const { clientIp, custom } = ws.data;
 *     console.log(`User ${custom?.userId} connected from ${clientIp}`);
 *   }
 * });
 * ```
 */
export interface BunWebSocketHandler<D extends Record<string, unknown> = Record<string, unknown>> {
	/** Maximum allowed message size in bytes */
	maxPayloadLength?: number;
	/** Maximum time in seconds the WebSocket can be idle before being closed */
	idleTimeout?: number;
	/** Handler for when a connection is opened */
	open?(ws: BunServerWebSocket<WebSocketData<D>>): void | Promise<void>;
	/** Handler for when a message is received */
	message?(ws: BunServerWebSocket<WebSocketData<D>>, message: string | BufferLike): void | Promise<void>;
	/** Handler for when a connection is closed */
	close?(ws: BunServerWebSocket<WebSocketData<D>>, code?: number, reason?: string): void | Promise<void>;
	/** Handler for when a connection encounters an error */
	error?(ws: BunServerWebSocket<WebSocketData<D>>, error: Error): void | Promise<void>;
	/** Handler for when the connection is drained (backpressure is relieved) */
	drain?(ws: BunServerWebSocket<WebSocketData<D>>): void | Promise<void>;
	/** Handler for ping frames */
	ping?(ws: BunServerWebSocket<WebSocketData<D>>, data: BufferLike): void | Promise<void>;
	/** Handler for pong frames */
	pong?(ws: BunServerWebSocket<WebSocketData<D>>, data: BufferLike): void | Promise<void>;
}

/**
 * Helper function type to get the client IP from a WebSocket connection.
 * Use this instead of ws.remoteAddress to get the real client IP behind proxies.
 *
 * @example
 * ```typescript
 * import { getWebSocketClientIp } from "@rabbit-company/web";
 *
 * app.websocket({
 *   open(ws) {
 *     const ip = getWebSocketClientIp(ws);
 *     console.log(`Connected from: ${ip}`);
 *   }
 * });
 * ```
 */
export type GetWebSocketClientIp = <D extends Record<string, unknown>>(ws: BunServerWebSocket<WebSocketData<D>>) => string | undefined;
