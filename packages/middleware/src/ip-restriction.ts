import type { Context, Middleware } from "@rabbit-company/web";
// Re-exported for compatibility with earlier releases; prefer importing these from "@rabbit-company/web"
export type { Context, Middleware, Next } from "@rabbit-company/web";
import { expandIpv6, isIpv4InCidr, isIpv6InCidr } from "./internal/ip.ts";

/**
 * IP restriction middleware configuration
 */
export interface IpRestrictionConfig<T extends Record<string, unknown>, B extends Record<string, unknown>> {
	/**
	 * Mode of operation
	 * - "whitelist": Only allow IPs in the list
	 * - "blacklist": Block IPs in the list
	 */
	mode: "whitelist" | "blacklist";

	/**
	 * List of IP addresses or CIDR ranges
	 * Supports both IPv4 and IPv6
	 * @example ["192.168.1.1", "10.0.0.0/8", "::1", "2001:db8::/32"]
	 */
	ips: string[];

	/**
	 * Custom message when access is denied
	 * Can be a string or a function that returns a string
	 * @default "Access denied"
	 */
	message?: string | ((ip: string) => string);

	/**
	 * HTTP status code when access is denied
	 * @default 403
	 */
	statusCode?: number;

	/**
	 * Function to skip IP restriction for certain requests
	 * @param ctx - Request context
	 * @returns True to skip restriction
	 */
	skip?: (ctx: Context<T, B>) => boolean | Promise<boolean>;

	/**
	 * Whether to log denied requests
	 * @default false
	 */
	logDenied?: boolean;

	/**
	 * Custom logger function
	 * @default console.warn
	 */
	logger?: (message: string, ip: string, ctx: Context<T, B>) => void;

	/**
	 * Whether to set a custom header with the restriction result
	 * Useful for debugging
	 * @default false
	 */
	setHeader?: boolean;

	/**
	 * Header name for restriction result
	 * @default "X-IP-Restriction"
	 */
	headerName?: string;
}

/**
 * Resolved configuration with all required fields
 * @internal
 */
interface ResolvedIpRestrictionConfig<T extends Record<string, unknown>, B extends Record<string, unknown>> extends Required<IpRestrictionConfig<T, B>> {
	message: string | ((ip: string) => string);
}

/**
 * Dynamic IP restriction instance
 */
export interface DynamicIpRestriction<
	T extends Record<string, unknown> = Record<string, unknown>,
	B extends Record<string, unknown> = Record<string, unknown>,
> {
	/**
	 * The middleware function to use in your app
	 */
	middleware: Middleware<T, B>;

	/**
	 * Update the configuration
	 * @param newConfig - Partial configuration to merge
	 */
	update(newConfig: Partial<IpRestrictionConfig<T, B>>): void;

	/**
	 * Add an IP address to the list
	 * @param ip - IP address or CIDR range to add
	 */
	addIp(ip: string): void;

	/**
	 * Remove an IP address from the list
	 * @param ip - IP address or CIDR range to remove
	 */
	removeIp(ip: string): void;

	/**
	 * Get the current configuration
	 * @returns A copy of the current configuration
	 */
	getConfig(): IpRestrictionConfig<T, B>;
}

/**
 * IP restriction middleware factory
 *
 * Creates middleware that allows or blocks requests based on IP address.
 * Supports both whitelist and blacklist modes with CIDR notation.
 *
 * Note: This middleware uses ctx.clientIp which is automatically set by the server.
 * If you're behind a proxy (Cloudflare, nginx, etc.), use ip-extract middleware first
 * to properly extract the real client IP from headers.
 *
 * @param config - IP restriction configuration
 * @returns Middleware function
 *
 * @example
 * ```typescript
 * // Direct connection (no proxy) - ctx.clientIp is already available
 * app.use(ipRestriction({
 *   mode: "whitelist",
 *   ips: ["192.168.1.0/24", "10.0.0.1"],
 *   message: "Access restricted to internal network"
 * }));
 *
 * // Behind a proxy - use ipExtract first
 * app.use(ipExtract("cloudflare"));
 * app.use(ipRestriction({
 *   mode: "blacklist",
 *   ips: ["192.168.1.100", "10.0.0.0/16"],
 *   logDenied: true
 * }));
 *
 * // Skip for authenticated users
 * app.use(ipRestriction({
 *   mode: "blacklist",
 *   ips: suspiciousIps,
 *   skip: async (ctx) => {
 *     const user = ctx.get("user");
 *     return user?.role === "admin";
 *   }
 * }));
 *
 * // Dynamic message based on IP
 * app.use("/admin/*", ipRestriction({
 *   mode: "whitelist",
 *   ips: ["10.0.0.0/8"],
 *   message: (ip) => `Access denied for ${ip}. Admin panel is restricted to internal network.`
 * }));
 * ```
 */
export function ipRestriction<T extends Record<string, unknown>, B extends Record<string, unknown>>(config: IpRestrictionConfig<T, B>): Middleware<T, B> {
	// Apply defaults with explicit type
	const options: ResolvedIpRestrictionConfig<T, B> = {
		statusCode: 403,
		message: "Access denied",
		logDenied: false,
		logger: console.warn,
		setHeader: false,
		headerName: "X-IP-Restriction",
		skip: undefined,
		...config,
	} as ResolvedIpRestrictionConfig<T, B>;

	// Pre-process IPs for faster lookup
	const processedIps = processIpList(options.ips);

	const middleware: Middleware<T, B> = async (ctx: Context<T, B>, next: () => Promise<void | Response>): Promise<void | Response> => {
		// Skip if configured
		if (options.skip && (await options.skip(ctx))) {
			return next();
		}

		// Get client IP from context (automatically set by the server)
		const clientIp = ctx.clientIp;

		// No IP found - deny by default
		if (!clientIp) {
			if (options.logDenied) {
				options.logger("IP restriction: No client IP found", "unknown", ctx);
			}

			const message = typeof options.message === "function" ? options.message("unknown") : options.message;

			return ctx.text(message, options.statusCode);
		}

		// Normalize IP
		const normalizedIp = unwrapMappedIpv4(normalizeIp(clientIp));

		// Check if IP is in the list
		const isInList = isIpInList(normalizedIp, processedIps);

		// Determine if access should be allowed
		const shouldAllow = options.mode === "whitelist" ? isInList : !isInList;

		// Set debug header if configured
		if (options.setHeader) {
			ctx.header(options.headerName, shouldAllow ? "allowed" : "denied");
		}

		// Deny access if not allowed
		if (!shouldAllow) {
			if (options.logDenied) {
				const action = options.mode === "whitelist" ? "not in whitelist" : "in blacklist";
				options.logger(`IP restriction: ${normalizedIp} ${action}`, normalizedIp, ctx);
			}

			const message = typeof options.message === "function" ? options.message(normalizedIp) : options.message;

			return ctx.text(message, options.statusCode);
		}

		// Continue to next middleware
		return next();
	};

	return middleware;
}

/**
 * Helper function to create IP restriction for common scenarios
 */
export const ipRestrictionPresets = {
	/**
	 * Allow only localhost connections
	 * @returns IP restriction config for localhost only
	 */
	localhostOnly: (): IpRestrictionConfig<Record<string, unknown>, Record<string, unknown>> => ({
		mode: "whitelist",
		ips: ["127.0.0.1", "::1"],
		message: "Access restricted to localhost",
	}),

	/**
	 * Allow only private network IPs (RFC 1918)
	 * @returns IP restriction config for private networks
	 */
	privateNetworkOnly: (): IpRestrictionConfig<Record<string, unknown>, Record<string, unknown>> => ({
		mode: "whitelist",
		ips: [
			"10.0.0.0/8", // Class A private
			"172.16.0.0/12", // Class B private
			"192.168.0.0/16", // Class C private
			"127.0.0.1", // Localhost
			"::1", // IPv6 localhost
			"fc00::/7", // IPv6 private
		],
		message: "Access restricted to private network",
	}),
} as const;

/**
 * Processed IP entry for efficient lookup
 * @internal
 */
interface ProcessedIp {
	type: "single" | "cidr";
	value: string;
	cidr?: {
		network: string;
		prefixLength: number;
		version: 4 | 6;
	};
}

/**
 * Checks an entry of the IP list. An invalid one never matches, which would silently let a blacklisted range in.
 *
 * @param entry - An IP address or CIDR range
 * @returns Whether the entry can match any address
 */
function isValidEntry(entry: string): boolean {
	const [address = "", prefix] = entry.split("/");
	const ip = normalizeIp(address);
	const maxPrefix = isIpv4(ip) ? 32 : isIpv6(ip) ? 128 : -1;
	if (prefix === undefined) return maxPrefix !== -1;

	const prefixLength = parseInt(prefix, 10);
	return prefixLength >= 0 && prefixLength <= maxPrefix;
}

/**
 * Process IP list for efficient lookup
 * @param ips - List of IP addresses or CIDR ranges
 * @returns Processed IP list
 * @internal
 */
function processIpList(ips: string[]): ProcessedIp[] {
	return ips.flatMap((ip: string): ProcessedIp[] => {
		const trimmed = ip.trim();
		// Left in the list, a mistyped range could match addresses it was never meant for ("10.0.0/8" matched "::1")
		if (!isValidEntry(trimmed)) {
			console.warn(`[ipRestriction] Ignoring "${trimmed}", which is not a valid IP address or CIDR range`);
			return [];
		}

		if (trimmed.includes("/")) {
			// CIDR notation
			const [network, prefix] = trimmed.split("/");
			const prefixLength = parseInt(prefix, 10);
			const version: 4 | 6 = isIpv4(network) ? 4 : 6;

			return [
				{
					type: "cidr",
					value: trimmed,
					cidr: {
						network: normalizeIp(network),
						prefixLength,
						version,
					},
				},
			];
		} else {
			// Single IP
			return [
				{
					type: "single",
					value: comparisonKey(unwrapMappedIpv4(normalizeIp(trimmed))),
				},
			];
		}
	});
}

/**
 * Check if IP is in the processed list
 * @param ip - Normalized IP address
 * @param list - Processed IP list
 * @returns True if IP is in the list
 * @internal
 */
function isIpInList(ip: string, list: ProcessedIp[]): boolean {
	for (const item of list) {
		if (item.type === "single") {
			if (comparisonKey(ip) === item.value) {
				return true;
			}
		} else if (item.cidr) {
			if (isIpInCidr(ip, item.cidr.network, item.cidr.prefixLength, item.cidr.version)) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Normalize IP address
 * @param ip - IP address to normalize
 * @returns Normalized IP address
 * @internal
 */
function normalizeIp(ip: string): string {
	if (!ip) return ip;
	ip = ip.trim();

	// Remove IPv6 brackets
	if (ip.startsWith("[") && ip.includes("]")) {
		ip = ip.substring(1, ip.indexOf("]"));
	}

	// Remove port from IPv4
	if (isIpv4(ip.split(":")[0]) && ip.includes(":")) {
		ip = ip.split(":")[0];
	}

	// Remove IPv6 zone identifier
	if (ip.includes("%")) {
		ip = ip.split("%")[0];
	}

	// Remove IPv4-mapped IPv6 prefix
	if (ip.startsWith("::ffff:")) {
		const ipv4 = ip.substring(7);
		if (isIpv4(ipv4)) {
			return ipv4;
		}
	}

	return ip.toLowerCase();
}

/**
 * Check if string is valid IPv4
 * @param ip - String to check
 * @returns True if valid IPv4
 * @internal
 */
/**
 * Turns an IPv4-mapped IPv6 address, dotted or in hex ("::ffff:7f00:1"), into plain IPv4.
 *
 * @param ip - A normalized IP address
 * @returns The IPv4 address, or the input unchanged
 */
function unwrapMappedIpv4(ip: string): string {
	if (!ip.includes(":") || !isIpv6(ip)) return ip;
	const hex = expandIpv6(ip);
	if (!hex.startsWith("00000000000000000000ffff")) return ip;
	const value = parseInt(hex.slice(24), 16);
	return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");
}

/**
 * Builds the form used to compare single addresses, so different spellings of one IPv6 address are equal.
 *
 * @param ip - A normalized IP address
 * @returns The fully expanded IPv6 address, or the input for IPv4
 */
function comparisonKey(ip: string): string {
	return ip.includes(":") && isIpv6(ip) ? expandIpv6(ip) : ip;
}

function isIpv4(ip: string): boolean {
	const parts = ip.split(".");
	if (parts.length !== 4) return false;

	return parts.every((part: string): boolean => {
		const num = parseInt(part, 10);
		return !isNaN(num) && num >= 0 && num <= 255 && part === num.toString();
	});
}

/**
 * Check if string is valid IPv6
 * @param ip - String to check
 * @returns True if valid IPv6
 * @internal
 */
function isIpv6(ip: string): boolean {
	// Remove zone identifier
	const cleanIp = ip.split("%")[0];

	// Basic IPv6 validation regex
	const ipv6Regex =
		/^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;

	return ipv6Regex.test(cleanIp);
}

/**
 * Check if IP is in CIDR range
 * @param ip - IP address to check
 * @param network - Network address
 * @param prefixLength - CIDR prefix length
 * @param version - IP version (4 or 6)
 * @returns True if IP is in range
 * @internal
 */
function isIpInCidr(ip: string, network: string, prefixLength: number, version: 4 | 6): boolean {
	if (version === 4) {
		if (!isIpv4(ip)) return false;
		return isIpv4InCidr(ip, network, prefixLength);
	} else {
		if (!isIpv6(ip)) return false;
		return isIpv6InCidr(ip, network, prefixLength);
	}
}

/**
 * Create a dynamic IP restriction that can be updated
 * @param initialConfig - Initial IP restriction configuration
 * @returns Dynamic IP restriction instance
 *
 * @example
 * ```typescript
 * const restriction = createDynamicIpRestriction({
 *   mode: "blacklist",
 *   ips: []
 * });
 *
 * app.use(restriction.middleware);
 *
 * // Later, add IPs dynamically
 * restriction.addIp("192.168.1.100");
 *
 * // Remove IPs
 * restriction.removeIp("192.168.1.100");
 *
 * // Update entire config
 * restriction.update({ mode: "whitelist" });
 * ```
 */
export function createDynamicIpRestriction<T extends Record<string, unknown>, B extends Record<string, unknown>>(
	initialConfig: IpRestrictionConfig<T, B>,
): DynamicIpRestriction<T, B> {
	let config: IpRestrictionConfig<T, B> = { ...initialConfig };
	let middleware: Middleware<T, B> = ipRestriction(config);

	return {
		middleware: (ctx: Context<T, B>, next: () => Promise<void | Response>): Response | Promise<void | Response> => middleware(ctx, next),

		update(newConfig: Partial<IpRestrictionConfig<T, B>>): void {
			config = { ...config, ...newConfig };
			middleware = ipRestriction(config);
		},

		addIp(ip: string): void {
			config.ips = [...config.ips, ip];
			middleware = ipRestriction(config);
		},

		removeIp(ip: string): void {
			config.ips = config.ips.filter((i: string): boolean => i !== ip);
			middleware = ipRestriction(config);
		},

		getConfig(): IpRestrictionConfig<T, B> {
			return { ...config };
		},
	};
}
