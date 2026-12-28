import type { Context, Middleware } from "@rabbit-company/web";
// Re-exported for compatibility with earlier releases; prefer importing these from "@rabbit-company/web"
export type { Context, Middleware, Next } from "@rabbit-company/web";
import { expandIpv6, isIpv4InCidr, isIpv6InCidr } from "./internal/ip.ts";

/**
 * Secure IP extraction configuration
 *
 * @interface IpExtractionConfig
 */
export interface IpExtractionConfig {
	/**
	 * Whether to trust proxy headers at all.
	 * Set to false if your app receives direct connections.
	 * @default false
	 */
	trustProxy: boolean;

	/**
	 * List of trusted proxy IPs or CIDR ranges.
	 * Only trust headers if request comes from these IPs.
	 * Supports IPv4 and IPv6 CIDR notation.
	 * The connecting address comes from the runtime adapter (listen, handleBun, handleDeno, handleNode, handleCloudflare).
	 * A request passed to app.handle() has no connecting address, so its headers are trusted without this check.
	 * @example ['10.0.0.0/8', '172.16.0.0/12', '192.168.1.1']
	 */
	trustedProxies?: string[];

	/**
	 * Which headers to trust and in what order.
	 * Common options: ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip']
	 *
	 * WARNING: Only include headers that your infrastructure actually sets!
	 * @default ['x-forwarded-for', 'x-real-ip']
	 */
	trustedHeaders?: string[];

	/**
	 * Maximum number of X-Forwarded-For entries to read, counted from the right.
	 * Proxies append the address they saw, so only the rightmost entries come from your infrastructure.
	 * Entries further left are whatever the client sent and are never used.
	 * @default 5
	 */
	maxProxyChain?: number;

	/**
	 * Number of rightmost X-Forwarded-For entries to pass over before looking for the client.
	 * For proxies that append their own address after the client's, such as Google Cloud load balancers.
	 * @default 0
	 */
	skipForwardedFor?: number;

	/**
	 * Cloud provider mode for automatic secure configuration
	 */
	cloudProvider?: "aws" | "cloudflare" | "gcp" | "azure" | "vercel" | "custom";

	/**
	 * Whether to log warnings for suspicious activity
	 * @default false
	 */
	logWarnings?: boolean;
}

/**
 * Cloud provider configuration type
 * @internal
 */
type CloudProviderConfig = Partial<IpExtractionConfig>;

/**
 * Default secure configurations for common cloud providers
 * @internal
 */
const CLOUD_CONFIGS: Record<string, CloudProviderConfig> = {
	aws: {
		trustProxy: true,
		trustedHeaders: ["x-forwarded-for"],
		maxProxyChain: 2,
		// AWS ALB/ELB appends the address it saw, so the client is the rightmost entry it did not add itself
	},
	cloudflare: {
		trustProxy: true,
		trustedHeaders: ["cf-connecting-ip", "x-forwarded-for"],
		// Cloudflare IP ranges (should be fetched dynamically in production)
		// See: https://www.cloudflare.com/ips/
		trustedProxies: [
			// IPv4
			"173.245.48.0/20",
			"103.21.244.0/22",
			"103.22.200.0/22",
			"103.31.4.0/22",
			"141.101.64.0/18",
			"108.162.192.0/18",
			"190.93.240.0/20",
			"188.114.96.0/20",
			"197.234.240.0/22",
			"198.41.128.0/17",
			"162.158.0.0/15",
			"104.16.0.0/13",
			"104.24.0.0/14",
			"172.64.0.0/13",
			"131.0.72.0/22",
			// IPv6
			"2400:cb00::/32",
			"2606:4700::/32",
			"2803:f800::/32",
			"2405:b500::/32",
			"2405:8100::/32",
			"2a06:98c0::/29",
			"2c0f:f248::/32",
		],
	},
	gcp: {
		trustProxy: true,
		trustedHeaders: ["x-forwarded-for"],
		// The load balancer appends "CLIENT_IP, LOAD_BALANCER_IP", so the last entry is its own address
		skipForwardedFor: 1,
		maxProxyChain: 3,
		// Google Front End proxy ranges, see https://cloud.google.com/load-balancing/docs/firewall-rules
		trustedProxies: ["35.191.0.0/16", "130.211.0.0/22", "2600:2d00:1:1::/64"],
	},
	azure: {
		trustProxy: true,
		// Application Gateway appends "IP:port". Other headers are not set by it, so a client could send them
		trustedHeaders: ["x-forwarded-for"],
		maxProxyChain: 2,
	},
	vercel: {
		trustProxy: true,
		trustedHeaders: ["x-forwarded-for", "x-real-ip", "x-vercel-forwarded-for"],
		maxProxyChain: 1,
	},
};

/**
 * IP extraction middleware factory
 *
 * Creates middleware that securely extracts the client IP address from requests,
 * handling various proxy configurations and preventing IP spoofing attacks.
 *
 * @template T - Context type parameter
 * @param {IpExtractionConfig | IpExtractionPreset} [config="direct"] - Configuration object or preset name
 * @returns {Middleware<T, B>} IP extraction middleware
 *
 * @example
 * ```typescript
 * // Direct connection (no proxy)
 * app.use(ipExtract("direct"));
 *
 * // Behind Cloudflare
 * app.use(ipExtract("cloudflare"));
 *
 * // Behind BurrowGate, only trusting headers from the BurrowGate host
 * app.use(ipExtract({ ...IP_EXTRACTION_PRESETS.burrowgate, trustedProxies: ["10.0.0.5"] }));
 *
 * // Custom configuration
 * app.use(ipExtract({
 *   trustProxy: true,
 *   trustedProxies: ["10.0.0.0/8"],
 *   trustedHeaders: ["x-real-ip"],
 *   logWarnings: true
 * }));
 *
 * // Access extracted IP
 * app.get("/api/info", (ctx) => {
 *   const clientIp = ctx.clientIp;
 *   // or
 *   const ip = getClientIp(ctx);
 *   return ctx.json({ ip });
 * });
 * ```
 */
export function ipExtract<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>>(
	config: IpExtractionConfig | keyof typeof IP_EXTRACTION_PRESETS = "direct",
): Middleware<T, B> {
	// Handle preset strings
	const resolvedConfig: IpExtractionConfig = typeof config === "string" ? IP_EXTRACTION_PRESETS[config] : config;

	// Apply defaults
	const finalConfig: Required<IpExtractionConfig> = {
		trustedProxies: [],
		trustedHeaders: ["x-forwarded-for", "x-real-ip"],
		maxProxyChain: 5,
		skipForwardedFor: 0,
		cloudProvider: "custom",
		logWarnings: false,
		...resolvedConfig,
	};

	// Apply cloud provider defaults
	if (finalConfig.cloudProvider !== "custom" && CLOUD_CONFIGS[finalConfig.cloudProvider]) {
		Object.assign(finalConfig, CLOUD_CONFIGS[finalConfig.cloudProvider], resolvedConfig);
	}

	// Create extractor function once
	const extractIp = createSecureIpExtractor(finalConfig);

	return async (ctx: Context<T, B>, next) => {
		try {
			// Extract IP and store it directly in context
			ctx.clientIp = extractIp(ctx);
		} catch (error) {
			// Log error but don't fail the request
			if (finalConfig.logWarnings) {
				console.error("[ipExtract] Failed to extract client IP:", error);
			}
		}

		// Continue to next middleware and pass its response back up the chain
		return next();
	};
}

/**
 * Helper function to get client IP from context
 *
 * Provides a type-safe way to access the client IP that was
 * extracted by the ipExtract middleware.
 *
 * @template T - Context type parameter
 * @param {Context<T, B>} ctx - Request context
 * @returns {string | undefined} The client IP address or undefined
 *
 * @example
 * ```typescript
 * app.use(ipExtract("cloudflare"));
 *
 * app.get("/api/log", (ctx) => {
 *   const ip = getClientIp(ctx);
 *   console.log(`Request from: ${ip}`);
 *   return ctx.text("OK");
 * });
 * ```
 */
export function getClientIp<T extends Record<string, unknown>, B extends Record<string, unknown>>(ctx: Context<T, B>): string | undefined {
	return ctx.clientIp;
}

/**
 * Securely extract client IP based on configuration
 *
 * @internal
 * @template T - Context type parameter
 * @param {Context<T, B>} ctx - Request context
 * @param {Required<IpExtractionConfig>} config - Resolved configuration
 * @returns {string | undefined} Extracted IP address
 */
function secureExtractClientIp<T extends Record<string, unknown>, B extends Record<string, unknown>>(
	ctx: Context<T, B>,
	config: Required<IpExtractionConfig>,
): string | undefined {
	// 1. If not trusting proxies, only use direct connection IP
	if (!config.trustProxy) {
		return ctx.clientIp ? normalizeIp(ctx.clientIp) : undefined;
	}

	// 2. Verify the request comes from a trusted proxy (if configured)
	if (config.trustedProxies.length > 0) {
		// Without the IP of the connection there is nothing to check the proxy by, and anyone could send the headers
		if (!ctx.clientIp) {
			if (config.logWarnings) {
				console.warn("[ipExtract] The connection IP is unknown, so forwarding headers are not trusted. Serve the app with listen() or a runtime handler");
			}
			return undefined;
		}

		if (!isIpTrusted(ctx.clientIp, config.trustedProxies)) {
			// Request didn't come from trusted proxy, use direct IP
			if (config.logWarnings) {
				console.warn(`[ipExtract] Untrusted proxy attempt from ${ctx.clientIp}`);
			}
			return ctx.clientIp ? normalizeIp(ctx.clientIp) : undefined;
		}
	}

	// 3. Check trusted headers in order
	const headers = ctx.req.headers;

	for (const headerName of config.trustedHeaders) {
		const headerValue = headers.get(headerName);
		if (!headerValue) continue;

		// Special handling for X-Forwarded-For
		if (headerName.toLowerCase() === "x-forwarded-for") {
			const ip = parseXForwardedFor(headerValue, config.trustedProxies, config.maxProxyChain, config.skipForwardedFor, config.logWarnings);
			if (ip) return ip;
		} else {
			// Single IP headers
			const ip = headerValue.trim();
			if (isValidIp(ip)) return normalizeIp(ip);
		}
	}

	// 4. Fall back to direct connection
	return ctx.clientIp ? normalizeIp(ctx.clientIp) : undefined;
}

/**
 * Parse X-Forwarded-For header securely
 *
 * Every proxy appends the address it received the request from, and the client can put anything in front.
 * So the header is read from the right: entries that are trusted proxies are skipped, and the first one that
 * is not is the client. Without `trustedProxies`, that is the rightmost entry, the one the proxy in front of
 * the app added. Only the last `maxChain` entries are read. If they are all trusted proxies, or one of them is
 * not an IP address, nothing is returned and the direct connection IP is used instead. `skip` entries at the
 * right end are passed over first, for proxies that append their own address after the client's.
 *
 * @internal
 * @param {string} value - X-Forwarded-For header value
 * @param {string[]} trustedProxies - Trusted proxy IPs and CIDR ranges
 * @param {number} maxChain - Maximum number of entries to read from the right
 * @param {number} skip - Number of rightmost entries to pass over first
 * @param {boolean} logWarnings - Whether to log warnings
 * @returns {string | undefined} The client IP, normalized, or undefined
 */
function parseXForwardedFor(value: string, trustedProxies: string[], maxChain: number, skip: number, logWarnings: boolean): string | undefined {
	const ips = value
		.split(",")
		.map((ip) => ip.trim())
		.filter(Boolean);

	const limit = Math.max(1, maxChain);
	for (let index = ips.length - 1 - Math.max(0, skip); index >= 0 && ips.length - index <= limit; index--) {
		const ip = normalizeIp(ips[index]!);
		if (!isValidIp(ip)) {
			if (logWarnings) console.warn(`[ipExtract] Invalid X-Forwarded-For entry: ${ips[index]}`);
			return undefined;
		}
		if (trustedProxies.length === 0 || !isIpTrusted(ip, trustedProxies)) return ip;
	}

	if (logWarnings && ips.length > 0) {
		console.warn(`[ipExtract] No client IP among the last ${limit} X-Forwarded-For entries`);
	}
	return undefined;
}

/**
 * Check if IP is in trusted list (supports CIDR notation)
 *
 * @internal
 * @param {string} ip - IP address to check
 * @param {string[]} trustedList - List of trusted IPs/CIDRs
 * @returns {boolean} True if IP is trusted
 */
function isIpTrusted(ip: string, trustedList: string[]): boolean {
	const normalizedIp = normalizeIp(ip);

	for (const trusted of trustedList) {
		if (trusted.includes("/")) {
			// CIDR notation
			if (isIpInCidr(normalizedIp, trusted)) {
				return true;
			}
		} else if (normalizedIp === trusted || (isIpv6(normalizedIp) && isIpv6(trusted) && expandIpv6(normalizedIp) === expandIpv6(trusted))) {
			// Exact match = IPv6 is compared by value, so "2001:DB8::1" equals "2001:db8:0:0:0:0:0:1"
			return true;
		}
	}

	return false;
}

/**
 * Check if IP is within CIDR range
 *
 * @internal
 * @param {string} ip - IP address to check
 * @param {string} cidr - CIDR range (e.g., "10.0.0.0/8")
 * @returns {boolean} True if IP is within range
 */
function isIpInCidr(ip: string, cidr: string): boolean {
	const [range, prefixLength] = cidr.split("/");

	// Reject malformed prefixes instead of reading them as /0, which would trust every address
	if (!/^\d{1,3}$/.test(prefixLength ?? "")) return false;
	const prefix = Number(prefixLength);

	if (isIpv4(ip) && isIpv4(range)) {
		return isIpv4InCidr(ip, range, prefix);
	}

	if (isIpv6(ip) && isIpv6(range)) {
		return isIpv6InCidr(ip, range, prefix);
	}

	return false;
}

/**
 * Check if string is a valid IPv4 address
 *
 * @internal
 * @param {string} ip - String to check
 * @returns {boolean} True if valid IPv4
 */
function isIpv4(ip: string): boolean {
	const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}$/;
	if (!ipv4Regex.test(ip)) return false;

	const parts = ip.split(".");
	return parts.every((part) => {
		const num = parseInt(part, 10);
		return num >= 0 && num <= 255;
	});
}

/**
 * Check if string is a valid IPv6 address
 *
 * @internal
 * @param {string} ip - String to check
 * @returns {boolean} True if valid IPv6
 */
function isIpv6(ip: string): boolean {
	// Basic IPv6 validation
	const ipv6Regex =
		/^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;
	return ipv6Regex.test(ip.split("%")[0]); // Remove zone index
}

/**
 * Validate IP address format (IPv4 and IPv6)
 *
 * @internal
 * @param {string} ip - String to validate
 * @returns {boolean} True if valid IP address
 */
function isValidIp(ip: string): boolean {
	return isIpv4(ip) || isIpv6(ip);
}

/**
 * Normalize IP address format
 *
 * Removes IPv6 prefixes, ports, brackets, and other formatting.
 *
 * @internal
 * @param {string} ip - IP address to normalize
 * @returns {string} Normalized IP address
 */
function normalizeIp(ip: string): string {
	if (!ip) return ip;
	ip = ip.trim();

	// Remove IPv6 prefix for IPv4
	if (ip.startsWith("::ffff:")) {
		ip = ip.substring(7);
	}

	// Remove IPv4 port
	if (isIpv4(ip.split(":")[0]) && ip.includes(":")) {
		ip = ip.split(":")[0];
	}

	// Remove brackets from IPv6
	if (ip.startsWith("[") && ip.includes("]")) {
		ip = ip.substring(1, ip.indexOf("]"));
	}

	return ip;
}

/**
 * Function type for IP extraction
 * @callback IpExtractor
 * @template T
 * @param {Context<T, B>} ctx - Request context
 * @returns {string | undefined} Extracted IP
 */
type IpExtractor = <T extends Record<string, unknown>, B extends Record<string, unknown>>(ctx: Context<T, B>) => string | undefined;

/**
 * Create a secure IP extractor function with configuration
 *
 * @internal
 * @param {Required<IpExtractionConfig>} config - Configuration
 * @returns {IpExtractor} IP extractor function
 */
function createSecureIpExtractor(config: Required<IpExtractionConfig>): IpExtractor {
	return <T extends Record<string, unknown>, B extends Record<string, unknown>>(ctx: Context<T, B>) => secureExtractClientIp(ctx, config);
}

/**
 * Predefined configurations for common deployment scenarios
 *
 * @example
 * ```typescript
 * // Use a preset
 * app.use(ipExtract("cloudflare"));
 *
 * // Access preset configuration
 * const cloudflareConfig = IP_EXTRACTION_PRESETS.cloudflare;
 * ```
 */
export const IP_EXTRACTION_PRESETS = {
	/**
	 * Direct connection (no proxy)
	 * Use when your application receives direct connections
	 */
	direct: {
		trustProxy: false,
		cloudProvider: undefined,
	} as IpExtractionConfig,

	/**
	 * Behind Cloudflare
	 * Automatically configures Cloudflare's IP ranges and headers
	 */
	cloudflare: {
		trustProxy: true,
		cloudProvider: "cloudflare",
	} as IpExtractionConfig,

	/**
	 * Behind AWS ALB/ELB
	 * Configures for AWS load balancers
	 */
	aws: {
		trustProxy: true,
		cloudProvider: "aws",
	} as IpExtractionConfig,

	/**
	 * Behind Google Cloud Load Balancer
	 * Configures for GCP load balancers
	 */
	gcp: {
		trustProxy: true,
		cloudProvider: "gcp",
	} as IpExtractionConfig,

	/**
	 * Behind Azure Application Gateway
	 * Configures for Azure load balancers
	 */
	azure: {
		trustProxy: true,
		cloudProvider: "azure",
	} as IpExtractionConfig,

	/**
	 * Behind Vercel
	 * Configures for Vercel's edge network
	 */
	vercel: {
		trustProxy: true,
		cloudProvider: "vercel",
	} as IpExtractionConfig,

	/**
	 * Custom nginx proxy
	 * Common configuration for nginx reverse proxy
	 */
	nginx: {
		trustProxy: true,
		trustedHeaders: ["x-real-ip", "x-forwarded-for"],
		maxProxyChain: 1,
	} as IpExtractionConfig,

	/**
	 * Behind BurrowGate reverse proxy
	 * BurrowGate replaces all client-supplied forwarding headers with the client IP it observed.
	 * Only safe when the origin is unreachable except through BurrowGate, or combined with
	 * `trustedProxies`. Prefer the `burrowgateOrigin` middleware, which verifies the signed IP.
	 */
	burrowgate: {
		trustProxy: true,
		trustedHeaders: ["x-burrowgate-client-ip", "x-real-ip"],
		maxProxyChain: 1,
	} as IpExtractionConfig,

	/**
	 * Development mode
	 * Trusts all headers - NEVER use in production!
	 */
	development: {
		trustProxy: true,
		trustedHeaders: ["x-forwarded-for", "x-real-ip", "cf-connecting-ip", "x-client-ip"],
		logWarnings: true,
	} as IpExtractionConfig,
} as const;

/**
 * Type for available IP extraction presets
 */
export type IpExtractionPreset = keyof typeof IP_EXTRACTION_PRESETS;
