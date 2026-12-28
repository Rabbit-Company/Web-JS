import type { Context, Middleware } from "@rabbit-company/web";
// Re-exported for compatibility with earlier releases; prefer importing these from "@rabbit-company/web"
export type { Context, Middleware, Next } from "@rabbit-company/web";
import { Buffer } from "node:buffer";
import { createHash, getHashes } from "node:crypto";
import { normalizePath, parseRequestUrl, testPattern } from "./internal/url.ts";

/**
 * Cache storage interface that all cache backends must implement.
 * Provides a consistent API for different storage mechanisms (memory, Redis, etc.)
 *
 * @interface CacheStorage
 */
export interface CacheStorage {
	/**
	 * Retrieve a cache entry by key
	 * @param {string} key - The cache key
	 * @returns {Promise<CacheEntry | null>} The cache entry or null if not found
	 */
	get(key: string): Promise<CacheEntry | null>;

	/**
	 * Store a cache entry
	 * @param {string} key - The cache key
	 * @param {CacheEntry} entry - The cache entry to store
	 * @param {number} [ttl] - Time to live in seconds
	 * @param {number} [maxStaleAge] - Maximum stale age in seconds for stale-while-revalidate
	 * @returns {Promise<void>}
	 */
	set(key: string, entry: CacheEntry, ttl?: number, maxStaleAge?: number): Promise<void>;

	/**
	 * Delete a cache entry
	 * @param {string} key - The cache key
	 * @returns {Promise<boolean>} True if the entry was deleted, false otherwise
	 */
	delete(key: string): Promise<boolean>;

	/**
	 * Clear all cache entries
	 * @returns {Promise<void>}
	 */
	clear(): Promise<void>;

	/**
	 * Check if a cache entry exists
	 * @param {string} key - The cache key
	 * @returns {Promise<boolean>} True if the entry exists, false otherwise
	 */
	has(key: string): Promise<boolean>;

	/**
	 * Get the number of entries in the cache
	 * @returns {Promise<number>} The number of cache entries
	 */
	size(): Promise<number>;
}

/**
 * Cached response data structure
 *
 * @interface CacheEntry
 */
export interface CacheEntry {
	/** HTTP status code */
	status: number;
	/** Response headers */
	headers: Record<string, string>;
	/** Response body as string */
	body: string;
	/** Set to "base64" when the body is binary data that can't be stored as text */
	encoding?: "base64";
	/** Request header values the response was made for, for headers in its Vary header that are not in the cache key */
	vary?: Record<string, string | null>;
	/** Timestamp when the entry was cached */
	timestamp: number;
	/** ETag value for conditional requests */
	etag?: string;
}

/**
 * Function signature for generating cache keys
 * @callback KeyGenerator
 * @param {Context<any>} ctx - The request context
 * @returns {string} The generated cache key
 */
export type KeyGenerator = (ctx: Context<any>) => string;

/**
 * Function signature for determining if a response should be cached
 * @callback ShouldCacheFunction
 * @param {Context<any>} ctx - The request context
 * @param {Response} res - The response
 * @returns {boolean} True if the response should be cached
 */
export type ShouldCacheFunction = (ctx: Context<any>, res: Response) => boolean;

/**
 * Function signature for determining if ETag should be generated
 * @callback ShouldGenerateETagFunction
 * @param {Context<any>} ctx - The request context
 * @param {Response} res - The response
 * @returns {boolean} True if ETag should be generated
 */
export type ShouldGenerateETagFunction = (ctx: Context<any>, res: Response) => boolean;

/**
 * Cache middleware configuration options
 *
 * @interface CacheConfig
 */
export interface CacheConfig {
	/**
	 * Cache storage backend
	 * @default new MemoryCache()
	 */
	storage?: CacheStorage;

	/**
	 * Default TTL in seconds
	 * @default 300 (5 minutes)
	 */
	ttl?: number;

	/**
	 * HTTP methods to cache
	 * @default ['GET', 'HEAD']
	 */
	methods?: string[];

	/**
	 * Function to generate cache key from request
	 * @default (ctx) => `${ctx.req.method}:${ctx.req.url}`
	 */
	keyGenerator?: KeyGenerator;

	/**
	 * Function to determine if response should be cached
	 * @default (ctx, res) => res.status >= 200 && res.status < 300
	 */
	shouldCache?: ShouldCacheFunction;

	/**
	 * Headers to vary cache by
	 * @default ['accept', 'accept-encoding']
	 */
	varyHeaders?: string[];

	/**
	 * Whether to respect Cache-Control headers
	 * @default true
	 */
	respectCacheControl?: boolean;

	/**
	 * Whether to add cache status header
	 * @default true
	 */
	addCacheHeader?: boolean;

	/**
	 * Cache status header name
	 * @default 'x-cache-status'
	 */
	cacheHeaderName?: string;

	/**
	 * Whether to cache private responses
	 * @default false
	 */
	cachePrivate?: boolean;

	/**
	 * Whether to also use the cache for requests that carry an Authorization, Cookie, X-Api-Key, X-Auth-Token,
	 * X-Access-Token or BurrowGate user header, and to store responses that set cookies. Those responses are usually different for every user,
	 * so by default such requests skip the cache, unless that header is listed in `varyHeaders`
	 * (which keeps a separate entry for each value). Enable only when the response is the same for everyone.
	 * @default false
	 */
	cacheAuthenticated?: boolean;

	/**
	 * Paths to exclude from caching
	 * @default []
	 */
	excludePaths?: (string | RegExp)[];

	/**
	 * Paths to include for caching (if set, only these paths are cached)
	 * @default undefined
	 */
	includePaths?: (string | RegExp)[];

	/**
	 * Whether to serve stale content while revalidating
	 * @default false
	 */
	staleWhileRevalidate?: boolean;

	/**
	 * Maximum stale age in seconds
	 * @default 86400 (24 hours)
	 */
	maxStaleAge?: number;

	/**
	 * Hash algorithm to use for ETag generation
	 * @default 'blake2b512'
	 * @see getAvailableHashAlgorithms() for available algorithms
	 */
	hashAlgorithm?: string;

	/**
	 * Whether to generate ETags for responses
	 * @default true
	 */
	generateETags?: boolean;

	/**
	 * Function to determine if ETag should be generated for a specific response
	 * @default Smart function that skips large files and certain content types
	 */
	shouldGenerateETag?: ShouldGenerateETagFunction;

	/**
	 * Maximum body size for ETag generation (in bytes)
	 * @default 1048576 (1MB)
	 */
	maxETagBodySize?: number;

	/**
	 * Maximum body size of a response to store (in bytes). Larger responses are sent without being cached.
	 * The storage counts entries, not bytes, so this is what bounds its memory: every new query string is
	 * a new entry with the default key. Use Infinity for no limit.
	 * @default 1048576 (1MB)
	 */
	maxBodySize?: number;

	/**
	 * Content types to skip ETag generation for
	 * @default ['image/', 'video/', 'audio/', 'application/octet-stream', 'application/zip', 'application/pdf']
	 */
	skipETagContentTypes?: string[];
}

/**
 * Storage item with expiry information
 * @internal
 */
interface MemoryCacheItem {
	/** The cached entry */
	entry: CacheEntry;
	/** Expiry timestamp for fresh content */
	expiry?: number;
	/** Delete timestamp for stale content */
	deleteAt?: number;
}

/**
 * In-memory cache implementation with automatic expiry.
 * Holds at most `maxEntries` entries and drops the oldest one when full.
 *
 * @class MemoryCache
 * @implements {CacheStorage}
 * @example
 * ```typescript
 * const cache = new MemoryCache();
 * await cache.set("key", entry, 300); // Cache for 5 minutes
 * const cached = await cache.get("key");
 * ```
 */
export class MemoryCache implements CacheStorage {
	/** Internal storage map */
	private cache = new Map<string, MemoryCacheItem>();
	/** Cleanup timers map */
	private timers = new Map<string, ReturnType<typeof setTimeout>>();
	/** Maximum number of entries */
	private maxEntries: number;

	/**
	 * Creates an in-memory cache
	 * @param {number} maxEntries - Maximum number of entries to keep (default 1000)
	 */
	constructor(maxEntries = 1000) {
		this.maxEntries = maxEntries;
	}

	/**
	 * Retrieve a cache entry
	 * @param {string} key - The cache key
	 * @returns {Promise<CacheEntry | null>} The cache entry or null
	 */
	async get(key: string): Promise<CacheEntry | null> {
		const item = this.cache.get(key);
		if (!item) return null;

		// Check hard delete time
		if (item.deleteAt && Date.now() > item.deleteAt) {
			await this.delete(key);
			return null;
		}

		// For stale-while-revalidate, we return entries even if past expiry
		// The middleware will handle checking if it's stale
		return item.entry;
	}

	/**
	 * Store a cache entry with automatic expiry
	 * @param {string} key - The cache key
	 * @param {CacheEntry} entry - The cache entry
	 * @param {number} [ttl] - Time to live in seconds
	 * @param {number} [maxStaleAge] - Maximum stale age in seconds
	 * @returns {Promise<void>}
	 */
	async set(key: string, entry: CacheEntry, ttl?: number, maxStaleAge?: number): Promise<void> {
		// Clear existing timer
		const existingTimer = this.timers.get(key);
		if (existingTimer) {
			clearTimeout(existingTimer);
			this.timers.delete(key);
		}

		const expiry = ttl ? Date.now() + ttl * 1000 : undefined;
		// For stale-while-revalidate, keep entry longer than TTL
		const deleteAt = ttl && maxStaleAge ? Date.now() + (ttl + maxStaleAge) * 1000 : expiry;

		this.cache.delete(key);
		while (this.cache.size >= this.maxEntries) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) break;
			await this.delete(oldest);
		}

		this.cache.set(key, { entry, expiry, deleteAt });

		// Set cleanup timer for the delete time
		if (deleteAt) {
			this.scheduleDelete(key, deleteAt);
		}
	}

	/**
	 * Deletes an entry once its time has come. A timer can't wait longer than about 24.8 days and would fire at once
	 * when asked to, which dropped responses with a long max-age right after they were stored.
	 * @param {string} key - The cache key
	 * @param {number} deleteAt - When to delete the entry, in milliseconds since the epoch
	 */
	private scheduleDelete(key: string, deleteAt: number): void {
		const timer = setTimeout(
			() => {
				if (Date.now() >= deleteAt) this.delete(key);
				else this.scheduleDelete(key, deleteAt);
			},
			Math.min(deleteAt - Date.now(), MAX_TIMER_DELAY),
		);
		this.timers.set(key, timer);
	}

	/**
	 * Delete a cache entry
	 * @param {string} key - The cache key
	 * @returns {Promise<boolean>} True if deleted
	 */
	async delete(key: string): Promise<boolean> {
		const timer = this.timers.get(key);
		if (timer) {
			clearTimeout(timer);
			this.timers.delete(key);
		}
		return this.cache.delete(key);
	}

	/**
	 * Clear all cache entries and timers
	 * @returns {Promise<void>}
	 */
	async clear(): Promise<void> {
		// Clear all timers
		for (const timer of this.timers.values()) {
			clearTimeout(timer);
		}
		this.timers.clear();
		this.cache.clear();
	}

	/**
	 * Check if a cache entry exists
	 * @param {string} key - The cache key
	 * @returns {Promise<boolean>} True if exists
	 */
	async has(key: string): Promise<boolean> {
		const item = this.cache.get(key);
		if (!item) return false;

		// Check hard delete time
		if (item.deleteAt && Date.now() > item.deleteAt) {
			await this.delete(key);
			return false;
		}

		return true;
	}

	/**
	 * Get the number of entries in the cache
	 * @returns {Promise<number>} The size
	 */
	async size(): Promise<number> {
		// Clean up expired entries first
		const now = Date.now();
		for (const [key, item] of this.cache.entries()) {
			if (item.deleteAt && now > item.deleteAt) {
				await this.delete(key);
			}
		}
		return this.cache.size;
	}
}

/**
 * LRU cache item with expiry
 * @internal
 */
interface LRUCacheItem {
	/** The cached entry */
	entry: CacheEntry;
	/** Time after which the entry is removed, including the allowed stale time */
	expiry?: number;
}

/**
 * LRU (Least Recently Used) cache implementation
 *
 * @class LRUCache
 * @implements {CacheStorage}
 * @example
 * ```typescript
 * const cache = new LRUCache(1000); // Max 1000 entries
 * await cache.set("key", entry);
 * ```
 */
export class LRUCache implements CacheStorage {
	/** Internal storage map */
	private cache = new Map<string, LRUCacheItem>();
	/** Maximum number of entries */
	private maxSize: number;

	/**
	 * Create a new LRU cache
	 * @param {number} [maxSize=1000] - Maximum number of entries
	 */
	constructor(maxSize = 1000) {
		this.maxSize = maxSize;
	}

	/**
	 * Get a cache entry and update its position
	 * @param {string} key - The cache key
	 * @returns {Promise<CacheEntry | null>} The cache entry or null
	 */
	async get(key: string): Promise<CacheEntry | null> {
		const item = this.cache.get(key);
		if (!item) return null;

		// Check expiry
		if (item.expiry && Date.now() > item.expiry) {
			await this.delete(key);
			return null;
		}

		// Move to end (most recently used)
		this.cache.delete(key);
		this.cache.set(key, item);

		return item.entry;
	}

	/**
	 * Store a cache entry
	 * @param {string} key - The cache key
	 * @param {CacheEntry} entry - The cache entry
	 * @param {number} [ttl] - Time to live in seconds
	 * @param {number} [maxStaleAge] - Extra seconds to keep the entry after it expires, for stale-while-revalidate
	 * @returns {Promise<void>}
	 */
	async set(key: string, entry: CacheEntry, ttl?: number, maxStaleAge?: number): Promise<void> {
		// Delete if exists to update position
		this.cache.delete(key);

		// Check size limit
		if (this.cache.size >= this.maxSize) {
			// Remove least recently used (first item)
			const firstKey = this.cache.keys().next().value;
			if (firstKey !== undefined) {
				this.cache.delete(firstKey);
			}
		}

		const expiry = ttl ? Date.now() + (ttl + (maxStaleAge ?? 0)) * 1000 : undefined;
		this.cache.set(key, { entry, expiry });
	}

	/**
	 * Delete a cache entry
	 * @param {string} key - The cache key
	 * @returns {Promise<boolean>} True if deleted
	 */
	async delete(key: string): Promise<boolean> {
		return this.cache.delete(key);
	}

	/**
	 * Clear all cache entries
	 * @returns {Promise<void>}
	 */
	async clear(): Promise<void> {
		this.cache.clear();
	}

	/**
	 * Check if a cache entry exists
	 * @param {string} key - The cache key
	 * @returns {Promise<boolean>} True if exists
	 */
	async has(key: string): Promise<boolean> {
		const item = this.cache.get(key);
		if (!item) return false;

		// Check expiry
		if (item.expiry && Date.now() > item.expiry) {
			await this.delete(key);
			return false;
		}

		return true;
	}

	/**
	 * Get the number of entries in the cache
	 * @returns {Promise<number>} The size
	 */
	async size(): Promise<number> {
		return this.cache.size;
	}
}

/** The longest delay a timer accepts, in milliseconds */
const MAX_TIMER_DELAY = 2 ** 31 - 1;

/** Statuses of responses that can't have a body */
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

/**
 * Cache control directives type
 */
type CacheControlDirectives = Record<string, string | boolean>;

/**
 * Parse Cache-Control header into directives
 * @param {string | null} header - The Cache-Control header value
 * @returns {CacheControlDirectives} Parsed directives
 * @example
 * parseCacheControl("max-age=300, public") // { "max-age": "300", "public": true }
 */
function parseCacheControl(header: string | null): CacheControlDirectives {
	if (!header) return {};

	const directives: CacheControlDirectives = {};
	const parts = header.split(",").map((p) => p.trim());

	for (const part of parts) {
		const [key, value] = part.split("=").map((s) => s.trim());
		directives[key.toLowerCase()] = value || true;
	}

	return directives;
}

/**
 * Calculate TTL from Cache-Control header
 * @param {CacheControlDirectives} cacheControl - Parsed cache control directives
 * @returns {number | null} TTL in seconds or null
 */
function getTTLFromCacheControl(cacheControl: CacheControlDirectives): number | null {
	if (cacheControl["no-store"] || cacheControl["no-cache"]) {
		return 0;
	}

	if (cacheControl["s-maxage"]) {
		const sMaxAge = parseInt(cacheControl["s-maxage"] as string, 10);
		if (!isNaN(sMaxAge)) {
			return sMaxAge;
		}
	}

	if (cacheControl["max-age"]) {
		const maxAge = parseInt(cacheControl["max-age"] as string, 10);
		if (!isNaN(maxAge)) {
			return maxAge;
		}
	}

	return null;
}

/**
 * Generate ETag from response body using specified hash algorithm
 * @param {string} body - The response body
 * @param {string} algorithm - The hash algorithm to use
 * @returns {Promise<string>} The generated ETag
 * @throws {Error} If the hash algorithm is not supported
 */
async function generateETag(body: Uint8Array, algorithm: string): Promise<string> {
	try {
		return createHash(algorithm).update(body).digest("hex");
	} catch (error) {
		throw new Error(`Hash algorithm '${algorithm}' is not supported. Available algorithms: ${getHashes().join(", ")}`);
	}
}

/**
 * Validate if a hash algorithm is available
 * @param {string} algorithm - The hash algorithm to validate
 * @returns {boolean} True if the algorithm is available
 */
function isHashAlgorithmAvailable(algorithm: string): boolean {
	return getHashes().includes(algorithm);
}

/**
 * Request headers that say who is asking. Responses to such requests are usually different for every user.
 */
const IDENTITY_HEADERS = [
	"authorization",
	"cookie",
	"x-api-key",
	"x-auth-token",
	"x-access-token",
	"x-burrowgate-session-assertion",
	"x-burrowgate-authenticated-user",
];

/**
 * Lists the request headers a response depends on that are not already part of the cache key.
 * @internal
 */
function unkeyedVary(vary: string | null | undefined, keyed: Set<string>): string[] {
	if (!vary) return [];
	return vary
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => name !== "" && !keyed.has(name));
}

/**
 * Checks that a cached response was made for the same values of the headers in its Vary header.
 * @internal
 */
function matchesVary(entry: CacheEntry, headers: Headers, keyed: Set<string>): boolean {
	const vary = storedHeader(entry.headers, "vary");
	return vary === undefined || unkeyedVary(vary, keyed).every((name) => entry.vary?.[name] === headers.get(name));
}

/**
 * Reads a header of a cache entry. Entries stored by this middleware have lowercase names, others may not.
 * @internal
 */
function storedHeader(headers: Record<string, string>, name: string): string | undefined {
	const value = headers[name];
	if (value !== undefined) return value;

	for (const key in headers) {
		if (key.toLowerCase() === name) return headers[key];
	}
	return undefined;
}

/**
 * Reads a response body up to a size limit, so a large or endless body is never held in memory as a whole.
 *
 * @param response - The response to read, usually a clone
 * @param limit - The largest size to read, in bytes
 * @returns The body, or null when it is larger than the limit
 * @internal
 */
async function readBody(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
	if (!response.body) return new Uint8Array(0);

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;

		size += value.byteLength;
		if (size > limit) {
			reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}

	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

/** Decodes UTF-8 and throws on bytes that are not valid UTF-8 */
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Turns a body into text for the cache. Bodies that are not valid UTF-8, such as images, are kept as base64.
 * @internal
 */
function encodeBody(bytes: Uint8Array): Pick<CacheEntry, "body" | "encoding"> {
	try {
		return { body: UTF8_DECODER.decode(bytes) };
	} catch {
		return { body: Buffer.from(bytes).toString("base64"), encoding: "base64" };
	}
}

/**
 * Restores the body of a cache entry.
 * @internal
 */
function decodeBody(entry: CacheEntry): string | Uint8Array<ArrayBuffer> {
	return entry.encoding === "base64" ? new Uint8Array(Buffer.from(entry.body, "base64")) : entry.body;
}

/**
 * Check if path matches any pattern in the list
 * @param {string} path - The path to match
 * @param {(string | RegExp)[]} patterns - Array of patterns
 * @returns {boolean} True if matches any pattern
 */
function matchesPath(path: string, patterns: (string | RegExp)[]): boolean {
	// "//api/private" and "/api/%70rivate" can reach the same route as "/api/private"
	const normalized = normalizePath(path);
	const spellings = normalized === path ? [path] : [path, normalized];

	return patterns.some((pattern) => spellings.some((value) => (typeof pattern === "string" ? value.startsWith(pattern) : testPattern(pattern, value))));
}

/**
 * Default function to determine if ETag should be generated
 * @param {Context<any>} ctx - The request context
 * @param {Response} res - The response
 * @param {number} maxBodySize - Maximum body size for ETag generation
 * @param {string[]} skipContentTypes - Content types to skip
 * @returns {boolean} True if ETag should be generated
 */
function defaultShouldGenerateETag(ctx: Context<any>, res: Response, maxBodySize: number, skipContentTypes: string[]): boolean {
	// Skip if already has ETag
	if (res.headers.get("etag")) {
		return false;
	}

	// Check content type
	const contentType = res.headers.get("content-type")?.toLowerCase() || "";
	for (const skipType of skipContentTypes) {
		if (contentType.includes(skipType.toLowerCase())) {
			return false;
		}
	}

	// Check content length if available
	const contentLength = res.headers.get("content-length");
	if (contentLength) {
		const size = parseInt(contentLength, 10);
		if (!isNaN(size) && size > maxBodySize) {
			return false;
		}
	}

	// Check if it's a range request
	if (res.status === 206 || ctx.req.headers.get("range")) {
		return false;
	}

	// Check if response is streaming
	const transferEncoding = res.headers.get("transfer-encoding");
	if (transferEncoding && transferEncoding.includes("chunked")) {
		return false;
	}

	return true;
}

/**
 * Cache middleware factory
 *
 * Creates a caching middleware that stores and serves responses from cache
 * based on the provided configuration.
 *
 * @template T - Context type parameter
 * @param {CacheConfig} [config={}] - Cache configuration
 * @returns {Middleware<T, B>} Cache middleware function
 *
 * @example
 * ```typescript
 * // Basic usage with default configuration
 * app.use(cache());
 *
 * // Custom configuration with LRU cache
 * app.use(cache({
 *   ttl: 600, // 10 minutes
 *   storage: new LRUCache(500),
 *   excludePaths: ['/api/auth', /^\/admin/]
 * }));
 *
 * // With Redis cache
 * app.use(cache({
 *   storage: new RedisCache(redisClient),
 *   staleWhileRevalidate: true,
 *   maxStaleAge: 3600 // 1 hour
 * }));
 *
 * // Disable ETags for large files
 * app.use(cache({
 *   generateETags: true,
 *   maxETagBodySize: 512 * 1024, // 512KB
 *   skipETagContentTypes: ['image/', 'video/', 'audio/']
 * }));
 *
 * // Custom ETag logic
 * app.use(cache({
 *   shouldGenerateETag: (ctx, res) => {
 *     // Only generate ETags for JSON responses
 *     const contentType = res.headers.get('content-type') || '';
 *     return contentType.includes('application/json');
 *   }
 * }));
 * ```
 */
export function cache<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>>(
	config: CacheConfig = {},
): Middleware<T, B> {
	// Apply defaults
	const options: Required<Omit<CacheConfig, "includePaths">> & Pick<CacheConfig, "includePaths"> = {
		storage: new MemoryCache(),
		ttl: 300,
		methods: ["GET", "HEAD"],
		keyGenerator: (ctx: Context<any>) => `${ctx.req.method}:${ctx.req.url}`,
		shouldCache: (ctx: Context<any>, res: Response) => res.status >= 200 && res.status < 300,
		varyHeaders: ["accept", "accept-encoding"],
		respectCacheControl: true,
		addCacheHeader: true,
		cacheHeaderName: "x-cache-status",
		cachePrivate: false,
		cacheAuthenticated: false,
		excludePaths: [],
		includePaths: undefined,
		staleWhileRevalidate: false,
		maxStaleAge: 86400,
		hashAlgorithm: "blake2b512",
		generateETags: true,
		shouldGenerateETag: (ctx: Context<any>, res: Response) => defaultShouldGenerateETag(ctx, res, options.maxETagBodySize, options.skipETagContentTypes),
		maxETagBodySize: 1048576, // 1MB
		maxBodySize: 1048576, // 1MB
		skipETagContentTypes: ["image/", "video/", "audio/", "application/octet-stream", "application/zip", "application/pdf", "application/x-", "font/"],
		...config,
	};

	/*
	// Validate hash algorithm on initialization (Disable validation because of a bug in Bun)
	if (!isHashAlgorithmAvailable(options.hashAlgorithm)) {
		const availableHashes = getHashes();
		throw new Error(`Hash algorithm '${options.hashAlgorithm}' is not supported. Available algorithms: ${availableHashes.join(", ")}`);
	}
	*/

	// Background revalidation tracker
	const revalidating = new Set<string>();
	const keyedHeaders = new Set(options.varyHeaders.map((header) => header.toLowerCase()));

	/**
	 * Tells whether a cached entry may still be served, fresh or within the stale-while-revalidate window.
	 */
	function isServable(entry: CacheEntry): boolean {
		const age = Math.floor((Date.now() - entry.timestamp) / 1000);
		let ttl = options.ttl;
		if (options.respectCacheControl) {
			const ccTTL = getTTLFromCacheControl(parseCacheControl(new Headers(entry.headers).get("cache-control")));
			if (ccTTL !== null) ttl = ccTTL;
		}
		return age < ttl || (options.staleWhileRevalidate && age < ttl + (options.maxStaleAge || 0));
	}

	/**
	 * Store response in cache
	 * @param {string} key - Cache key
	 * @param {Response} response - Response to cache
	 * @param {CacheControlDirectives} [cacheControl] - Parsed cache control
	 * @param {Uint8Array} [knownBody] - The body of the response, when it was read already
	 * @returns {Promise<void>}
	 */
	async function storeCachedResponse(
		ctx: Context<any, any>,
		key: string,
		response: Response,
		cacheControl?: CacheControlDirectives,
		knownBody?: Uint8Array<ArrayBuffer>,
	): Promise<void> {
		// Check if response is cacheable
		if (options.respectCacheControl) {
			const cc = cacheControl || parseCacheControl(response.headers.get("cache-control"));
			if (cc["no-store"]) {
				return;
			}
			if (cc["private"] && !options.cachePrivate) {
				return;
			}
		}

		if (!options.cacheAuthenticated && response.headers.has("set-cookie")) {
			return;
		}

		// A part of a response, sent for a Range request, must not be served to those who ask for the whole
		if (response.status === 206 || response.headers.has("content-range")) {
			return;
		}

		const vary = unkeyedVary(response.headers.get("vary"), keyedHeaders);
		if (vary.includes("*")) {
			return;
		}

		// Read everything from the headers before the first await. The response is returned to outer middleware
		// in the meantime, and headers they add (they run on cache hits as well) must not end up in the entry.
		const etag = response.headers.get("etag") || undefined;

		// Extract headers
		const headers: Record<string, string> = {};
		response.headers.forEach((value, key) => {
			// Skip headers that shouldn't be cached
			if (!["set-cookie", "age", options.cacheHeaderName.toLowerCase()].includes(key.toLowerCase())) {
				headers[key] = value;
			}
		});

		// Read the body from a clone, unless it was read already or is larger than what may be stored
		if (Number(response.headers.get("content-length")) > options.maxBodySize) {
			return;
		}
		const bytes = knownBody ?? (await readBody(response.clone(), options.maxBodySize));
		if (bytes === null || bytes.byteLength > options.maxBodySize) {
			return;
		}
		const body = encodeBody(bytes);

		// Create cache entry
		const entry: CacheEntry = {
			status: response.status,
			headers,
			...body,
			timestamp: Date.now(),
			etag,
			...(vary.length > 0 ? { vary: Object.fromEntries(vary.map((name) => [name, ctx.req.headers.get(name)])) } : {}),
		};

		// Calculate TTL
		let ttl = options.ttl;
		if (options.respectCacheControl) {
			const cc = cacheControl || parseCacheControl(headers["cache-control"] ?? null);
			const ccTTL = getTTLFromCacheControl(cc);
			if (ccTTL !== null) {
				ttl = ccTTL;
			}
		}

		// Store in cache with error handling
		if (ttl > 0) {
			try {
				await options.storage.set(key, entry, ttl, options.staleWhileRevalidate ? options.maxStaleAge : 0);
			} catch (error) {
				// Ignore storage errors
			}
		}
	}

	return async (ctx: Context<T, B>, next) => {
		// Check if method is cacheable
		if (!options.methods.includes(ctx.req.method)) {
			return next();
		}

		// Check path filters, which is the only use of the parsed URL
		if (options.excludePaths.length > 0 || options.includePaths) {
			const path = parseRequestUrl(ctx.req.url).pathname;

			if (options.excludePaths.length > 0 && matchesPath(path, options.excludePaths)) {
				return next();
			}

			if (options.includePaths && !matchesPath(path, options.includePaths)) {
				return next();
			}
		}

		// WebSocket upgrades must reach the upgrade, never a cached HTTP response
		if (ctx.req.headers.get("upgrade")?.toLowerCase() === "websocket") {
			return next();
		}

		if (!options.cacheAuthenticated && IDENTITY_HEADERS.some((header) => ctx.req.headers.has(header) && !keyedHeaders.has(header))) {
			return next();
		}

		// Generate cache key
		let cacheKey = options.keyGenerator(ctx);

		// Add vary headers to key
		if (options.varyHeaders.length > 0) {
			const varyParts: string[] = [];
			for (const header of options.varyHeaders) {
				const value = ctx.req.headers.get(header);
				if (value) {
					varyParts.push(header, value);
				}
			}
			if (varyParts.length > 0) {
				// Follows a "?" so storages that look up entries by path can cut it off like a query string.
				// URLs have no spaces, so a real query can't be made to look like this part of the key.
				cacheKey += `? vary=${JSON.stringify(varyParts)}`;
			}
		}

		// Check cache with error handling
		let cached: CacheEntry | null = null;
		try {
			cached = await options.storage.get(cacheKey);
		} catch (error) {
			// Log error but continue without cache
			console.error("Cache storage get error:", error);
		}

		// The response was made for other values of the headers it depends on, such as another Origin
		if (cached && !matchesVary(cached, ctx.req.headers, keyedHeaders)) {
			cached = null;
		}

		// Handle conditional requests
		if (cached && cached.etag && ctx.req.headers.get("if-none-match") === cached.etag && isServable(cached)) {
			const age = Math.floor((Date.now() - cached.timestamp) / 1000);
			const headers = new Headers(cached.headers);

			// Add age header
			headers.set("age", age.toString());

			// Add cache status header
			if (options.addCacheHeader) {
				headers.set(options.cacheHeaderName, "HIT");
			}

			// Ensure ETag is set
			if (cached.etag) {
				headers.set("etag", cached.etag);
			}

			return new Response(null, {
				status: 304,
				headers,
			});
		}

		// Serve from cache if available
		if (cached) {
			const age = Math.floor((Date.now() - cached.timestamp) / 1000);
			const headers = new Headers(cached.headers);

			// Check if still fresh
			let ttl = options.ttl;
			if (options.respectCacheControl) {
				const cacheControl = parseCacheControl(headers.get("cache-control"));
				const ccTTL = getTTLFromCacheControl(cacheControl);
				if (ccTTL !== null) {
					ttl = ccTTL;
				}
			}

			const isFresh = age < ttl;
			const isStale = !isFresh && options.staleWhileRevalidate && age < ttl + (options.maxStaleAge || 0);

			if (isFresh || isStale) {
				// Add cache headers
				headers.set("age", age.toString());
				if (options.addCacheHeader) {
					headers.set(options.cacheHeaderName, isFresh ? "HIT" : "STALE");
				}

				// For stale content, setup background revalidation
				if (isStale && !revalidating.has(cacheKey)) {
					revalidating.add(cacheKey);

					const revalidate = async () => {
						try {
							const fresh = await next();
							if (fresh instanceof Response && fresh.ok && options.shouldCache(ctx, fresh)) {
								await storeCachedResponse(ctx, cacheKey, fresh);
							}
						} catch {
						} finally {
							revalidating.delete(cacheKey);
						}
					};

					const { setImmediate } = globalThis as { setImmediate?: (callback: () => void) => unknown };
					if (setImmediate) setImmediate(revalidate);
					else setTimeout(revalidate, 0);
				}

				const response = new Response(NULL_BODY_STATUS.has(cached.status) ? null : decodeBody(cached), {
					status: cached.status,
					headers,
				});

				return response;
			}
		}

		const response = await next();

		// Process response for caching and ETag
		if (response instanceof Response) {
			// Add cache status header for miss
			if (options.addCacheHeader) {
				response.headers.set(options.cacheHeaderName, "MISS");
			}

			// Check if we should cache this response
			if (options.shouldCache(ctx, response)) {
				// Check if we should generate ETag
				if (options.generateETags && !NULL_BODY_STATUS.has(response.status) && options.shouldGenerateETag && options.shouldGenerateETag(ctx, response)) {
					// Read a clone of the body for ETag generation, as far as the size limit
					const body = await readBody(response.clone(), options.maxETagBodySize);

					// Only generate ETag if body is within size limit
					if (body !== null) {
						const etag = await generateETag(body, options.hashAlgorithm);

						// Create new response with ETag header
						const headers = new Headers(response.headers);
						headers.set("etag", etag);

						// Store in background (don't block response)
						const responseWithEtag = new Response(body, {
							status: response.status,
							statusText: response.statusText,
							headers,
						});

						// Cache the response with ETag, with the body that was just read
						storeCachedResponse(ctx, cacheKey, responseWithEtag, undefined, body).catch(() => {
							// Ignore storage errors
						});

						return responseWithEtag;
					}
				}

				// Cache the original response without ETag generation
				storeCachedResponse(ctx, cacheKey, response.clone()).catch(() => {
					// Ignore storage errors
				});
			}
		}

		return response;
	};
}

/**
 * Get list of available hash algorithms for ETags
 *
 * Utility function to list all hash algorithms available for ETags.
 *
 * @returns {string[]} Array of available hash algorithm names
 *
 * @example
 * ```typescript
 * const algorithms = getAvailableHashAlgorithms();
 * console.log('Available algorithms:', algorithms);
 * // Output: ['blake2b512', 'blake2s256', 'md5', 'sha1', 'sha256', 'sha512', ...]
 * ```
 */
export function getAvailableHashAlgorithms(): string[] {
	return getHashes();
}

/**
 * Redis client interface
 * @interface RedisClient
 */
export interface RedisClient {
	/** Get a value by key */
	get(key: string): Promise<string | null>;
	/** Set a value */
	set(key: string, value: string): Promise<"OK">;
	/** Set a value with expiry */
	setex(key: string, seconds: number, value: string): Promise<"OK">;
	/** Delete one or more keys */
	del(...keys: string[]): Promise<number>;
	/** Check if key exists */
	exists(key: string): Promise<number>;
	/** Get keys by pattern */
	keys(pattern: string): Promise<string[]>;
	/** Scan keys */
	scan(cursor: string, ...args: any[]): Promise<[string, string[]]>;
}

/**
 * Redis cache implementation
 *
 * Provides cache storage using Redis as the backend.
 * Supports all standard cache operations plus pattern-based deletion.
 *
 * @class RedisCache
 * @implements {CacheStorage}
 *
 * @example
 * ```typescript
 * // With ioredis
 * import Redis from 'ioredis';
 * const redis = new Redis();
 * const cache = new RedisCache(redis);
 *
 * // With node-redis
 * import { createClient } from 'redis';
 * const client = createClient();
 * await client.connect();
 * const cache = new RedisCache(client);
 * ```
 */
export class RedisCache implements CacheStorage {
	/** Redis client instance */
	private client: RedisClient;
	/** Key prefix for namespacing */
	private keyPrefix: string;
	/** Number of keys to scan at once */
	private scanCount: number;

	/**
	 * Create a new Redis cache instance
	 * @param {RedisClient} client - Redis client instance
	 * @param {string} [keyPrefix="cache:"] - Prefix for all cache keys
	 * @param {number} [scanCount=100] - Number of keys to scan per iteration
	 */
	constructor(client: RedisClient, keyPrefix = "cache:", scanCount = 100) {
		this.client = client;
		this.keyPrefix = keyPrefix;
		this.scanCount = scanCount;
	}

	/**
	 * Get the full Redis key with prefix
	 * @private
	 * @param {string} key - The cache key
	 * @returns {string} The prefixed key
	 */
	private getKey(key: string): string {
		return `${this.keyPrefix}${key}`;
	}

	/**
	 * Get a cache entry from Redis
	 * @param {string} key - The cache key
	 * @returns {Promise<CacheEntry | null>} The cache entry or null
	 */
	async get(key: string): Promise<CacheEntry | null> {
		try {
			const data = await this.client.get(this.getKey(key));
			if (!data) return null;

			const entry = JSON.parse(data) as CacheEntry;
			return entry;
		} catch (error) {
			// Handle JSON parse errors or Redis errors
			return null;
		}
	}

	/**
	 * Store a cache entry in Redis
	 * @param {string} key - The cache key
	 * @param {CacheEntry} entry - The cache entry
	 * @param {number} [ttl] - Time to live in seconds
	 * @param {number} [maxStaleAge] - Maximum stale age in seconds
	 * @returns {Promise<void>}
	 */
	async set(key: string, entry: CacheEntry, ttl?: number, maxStaleAge?: number): Promise<void> {
		const data = JSON.stringify(entry);
		const redisKey = this.getKey(key);

		try {
			// For Redis, we use the total TTL (fresh + stale)
			const totalTtl = ttl && maxStaleAge ? ttl + maxStaleAge : ttl;
			if (totalTtl && totalTtl > 0) {
				await this.client.setex(redisKey, totalTtl, data);
			} else {
				await this.client.set(redisKey, data);
			}
		} catch (error) {
			// Log error but don't throw - caching should not break the app
			console.error("Redis cache set error:", error);
		}
	}

	/**
	 * Delete a cache entry from Redis
	 * @param {string} key - The cache key
	 * @returns {Promise<boolean>} True if deleted
	 */
	async delete(key: string): Promise<boolean> {
		try {
			const result = await this.client.del(this.getKey(key));
			return result > 0;
		} catch (error) {
			return false;
		}
	}

	/**
	 * Clear all cache entries
	 * Uses SCAN to avoid blocking Redis
	 * @returns {Promise<void>}
	 */
	async clear(): Promise<void> {
		try {
			// Use SCAN to avoid blocking Redis with KEYS command
			let cursor = "0";
			const pattern = `${this.keyPrefix}*`;

			do {
				const [nextCursor, keys] = await this.client.scan(cursor, "MATCH", pattern, "COUNT", this.scanCount);

				if (keys.length > 0) {
					await this.client.del(...keys);
				}

				cursor = nextCursor;
			} while (cursor !== "0");
		} catch (error) {
			console.error("Redis cache clear error:", error);
		}
	}

	/**
	 * Check if a cache entry exists
	 * @param {string} key - The cache key
	 * @returns {Promise<boolean>} True if exists
	 */
	async has(key: string): Promise<boolean> {
		try {
			const exists = await this.client.exists(this.getKey(key));
			return exists > 0;
		} catch (error) {
			return false;
		}
	}

	/**
	 * Get the number of cache entries
	 * Uses SCAN to avoid blocking Redis
	 * @returns {Promise<number>} The number of entries
	 */
	async size(): Promise<number> {
		try {
			// Use SCAN to count keys without blocking
			let cursor = "0";
			let count = 0;
			const pattern = `${this.keyPrefix}*`;

			do {
				const [nextCursor, keys] = await this.client.scan(cursor, "MATCH", pattern, "COUNT", this.scanCount);

				count += keys.length;
				cursor = nextCursor;
			} while (cursor !== "0");

			return count;
		} catch (error) {
			return 0;
		}
	}

	/**
	 * Delete multiple keys by pattern (Redis-specific feature)
	 * Useful for cache invalidation
	 * @param {string} pattern - Pattern to match keys (supports * and ?)
	 * @returns {Promise<number>} Number of keys deleted
	 * @example
	 * ```typescript
	 * // Delete all POST cache entries
	 * await cache.deletePattern("POST:*");
	 * // Delete all entries for a specific path
	 * await cache.deletePattern("GET:/api/users/*");
	 * ```
	 */
	async deletePattern(pattern: string): Promise<number> {
		try {
			let cursor = "0";
			let deletedCount = 0;
			const searchPattern = `${this.keyPrefix}${pattern}`;

			do {
				const [nextCursor, keys] = await this.client.scan(cursor, "MATCH", searchPattern, "COUNT", this.scanCount);

				if (keys.length > 0) {
					deletedCount += await this.client.del(...keys);
				}

				cursor = nextCursor;
			} while (cursor !== "0");

			return deletedCount;
		} catch (error) {
			console.error("Redis deletePattern error:", error);
			return 0;
		}
	}
}

/**
 * Redis cache creation options
 * @interface RedisCreateOptions
 */
export interface RedisCreateOptions {
	/** Key prefix for namespacing */
	keyPrefix?: string;
	/** Number of keys to scan per iteration */
	scanCount?: number;
}

/**
 * Create a Redis cache instance with common Redis clients
 *
 * Helper function to create a Redis cache with proper configuration.
 * Supports both ioredis and node-redis clients.
 *
 * @param {RedisClient} client - Redis client instance
 * @param {RedisCreateOptions} [options] - Redis cache options
 * @returns {RedisCache} Configured Redis cache instance
 *
 * @example
 * ```typescript
 * // With ioredis
 * import Redis from 'ioredis';
 * const redis = new Redis();
 * const cache = createRedisCache(redis);
 *
 * // With node-redis
 * import { createClient } from 'redis';
 * const client = createClient();
 * await client.connect();
 * const cache = createRedisCache(client);
 *
 * // With custom options
 * const cache = createRedisCache(redis, {
 *   keyPrefix: 'myapp:cache:',
 *   scanCount: 200
 * });
 *
 * // Use in middleware
 * app.use(cache({ storage: cache }));
 * ```
 */
export function createRedisCache(client: RedisClient, options?: RedisCreateOptions): RedisCache {
	return new RedisCache(client, options?.keyPrefix, options?.scanCount);
}

/**
 * Cache invalidation options
 * @interface CacheInvalidateOptions
 */
export interface CacheInvalidateOptions {
	/** Cache storage to invalidate */
	storage: CacheStorage;
	/** Patterns to match for invalidation (Redis only) */
	patterns?: (string | RegExp)[];
	/** Specific keys to invalidate */
	keys?: string[];
}

/**
 * Cache utility functions interface
 * @interface CacheUtils
 */
export interface CacheUtils {
	/**
	 * Create a cache invalidation middleware
	 * @template T - Context type parameter
	 * @param {CacheInvalidateOptions} options - Invalidation options
	 * @returns {Middleware<T, B>} Invalidation middleware
	 */
	invalidate<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>>(
		options: CacheInvalidateOptions,
	): Middleware<T, B>;

	/**
	 * Clear entire cache
	 * @param {CacheStorage} storage - Cache storage to clear
	 * @returns {Promise<void>}
	 */
	clear(storage: CacheStorage): Promise<void>;

	/**
	 * Get cache statistics
	 * @param {CacheStorage} storage - Cache storage
	 * @returns {Promise<{ size: number }>} Cache statistics
	 */
	stats(storage: CacheStorage): Promise<{ size: number }>;
}

/**
 * Cache invalidation utilities
 *
 * Provides utility functions for cache management including
 * invalidation, clearing, and statistics.
 *
 * @type {CacheUtils}
 * @example
 * ```typescript
 * // Invalidate specific keys after mutation
 * app.post('/posts',
 *   createPost,
 *   cacheUtils.invalidate({
 *     storage: redisCache,
 *     keys: ['GET:/posts', 'GET:/posts/latest']
 *   })
 * );
 *
 * // Invalidate by patterns (Redis only)
 * app.put('/posts/:id',
 *   updatePost,
 *   cacheUtils.invalidate({
 *     storage: redisCache,
 *     patterns: ['GET:/posts', 'GET:/posts/*']
 *   })
 * );
 *
 * // Clear entire cache
 * await cacheUtils.clear(cache);
 *
 * // Get cache statistics
 * const stats = await cacheUtils.stats(cache);
 * console.log(`Cache has ${stats.size} entries`);
 * ```
 */
export const cacheUtils: CacheUtils = {
	/**
	 * Create a cache invalidation middleware
	 *
	 * Invalidates cache entries after successful mutations.
	 * Supports both specific key invalidation and pattern-based
	 * invalidation for Redis.
	 *
	 * @template T - Context type parameter
	 * @param {CacheInvalidateOptions} options - Invalidation options
	 * @returns {Middleware<T, B>} Middleware function
	 *
	 * @example
	 * ```typescript
	 * // Invalidate specific keys
	 * app.post('/posts',
	 *   createPost,
	 *   cacheUtils.invalidate({
	 *     storage: redisCache,
	 *     keys: ['GET:/posts', 'GET:/posts/latest']
	 *   })
	 * );
	 *
	 * // Invalidate by patterns (Redis only)
	 * app.put('/posts/:id',
	 *   updatePost,
	 *   cacheUtils.invalidate({
	 *     storage: redisCache,
	 *     patterns: ['GET:/posts', 'GET:/posts/*']
	 *   })
	 * );
	 * ```
	 */
	invalidate<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>>(
		options: CacheInvalidateOptions,
	): Middleware<T, B> {
		return async (ctx, next) => {
			const response = await next();

			// Only invalidate on successful mutations
			if (response instanceof Response && response.status >= 200 && response.status < 300) {
				// Invalidate specific keys
				if (options.keys) {
					await Promise.all(options.keys.map((key) => options.storage.delete(key)));
				}

				// Pattern-based invalidation for Redis
				if (options.patterns && "deletePattern" in options.storage) {
					const redisStorage = options.storage as RedisCache;
					await Promise.all(
						options.patterns.map(async (pattern) => {
							if (typeof pattern === "string") {
								// Convert glob patterns to Redis patterns
								const redisPattern = pattern.replace(/\*/g, "*").replace(/\?/g, "?");
								await redisStorage.deletePattern(redisPattern);
							}
							// RegExp patterns not supported by Redis SCAN
						}),
					);
				}
			}

			return response;
		};
	},

	/**
	 * Clear entire cache
	 *
	 * Removes all entries from the cache storage.
	 *
	 * @param {CacheStorage} storage - Cache storage to clear
	 * @returns {Promise<void>}
	 *
	 * @example
	 * ```typescript
	 * // Clear all cache entries
	 * await cacheUtils.clear(cache);
	 * ```
	 */
	clear(storage: CacheStorage): Promise<void> {
		return storage.clear();
	},

	/**
	 * Get cache statistics
	 *
	 * Returns information about the cache including the number
	 * of stored entries.
	 *
	 * @param {CacheStorage} storage - Cache storage
	 * @returns {Promise<{ size: number }>} Cache statistics
	 *
	 * @example
	 * ```typescript
	 * const stats = await cacheUtils.stats(cache);
	 * console.log(`Cache has ${stats.size} entries`);
	 * ```
	 */
	async stats(storage: CacheStorage): Promise<{ size: number }> {
		return {
			size: await storage.size(),
		};
	},
};
