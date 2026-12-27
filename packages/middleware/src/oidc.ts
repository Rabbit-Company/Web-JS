import type { Context, Middleware } from "@rabbit-company/web";
import { createOidcHandlers, type CallbackResult, type LogoutRequest, type OidcClient, type OidcError, type StartLoginOptions } from "@rabbit-company/oidc";
export {
	OidcClient,
	OidcError,
	signJwt,
	type CallbackResult,
	type EndSessionOptions,
	type Fetcher,
	type InitiatedLogin,
	type JwsAlgorithm,
	type LoginResult,
	type LogoutRequest,
	type OidcClientOptions,
	type OidcErrorCode,
	type OidcIdentity,
	type PendingLogin,
	type ProviderMetadata,
	type PublicJwk,
	type PushedAuthorizationMode,
	type ReplayStore,
	type ResponseMode,
	type StartedLogin,
	type StartLoginOptions,
	type TokenEndpointAuthMethod,
	type TokenSet,
} from "@rabbit-company/oidc";

/**
 * Options for the {@link oidc} middleware.
 *
 * @template T - The shape of the context state.
 * @template B - The shape of the environment bindings.
 */
export interface OidcOptions<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> {
	/**
	 * The client to use, or a function that picks one for the request, for example per tenant.
	 * Return `null` when single sign-on is not available, and the request gets a 404.
	 */
	client: OidcClient | ((ctx: Context<T, B>) => OidcClient | null | Promise<OidcClient | null>);

	/**
	 * Secret that seals the pending login cookie, at least 32 bytes.
	 * Keep it stable across restarts and the same on every server instance, or logins in progress fail.
	 */
	secret: string | Uint8Array;

	/**
	 * Name of the pending login cookie. It gets the `__Host-` prefix when the redirect URI uses https.
	 * Default: "oidc_login"
	 */
	cookieName?: string;

	/**
	 * Query parameter of the login route that names where to go after the login.
	 * Default: "returnTo"
	 */
	returnToParam?: string;

	/**
	 * Extra authorization parameters for a login, such as `prompt` or `loginHint`.
	 */
	loginOptions?: (ctx: Context<T, B>) => StartLoginOptions | Promise<StartLoginOptions>;

	/**
	 * Called after a successful login. Create your session here and return the response, usually a
	 * redirect to `returnTo`. The pending login cookie is cleared on the response for you.
	 */
	onLogin: (ctx: Context<T, B>, result: CallbackResult) => Response | Promise<Response>;

	/**
	 * Called when a login fails.
	 * Default: a plain text 400 response with the error message.
	 */
	onError?: (ctx: Context<T, B>, error: OidcError) => Response | Promise<Response>;

	/**
	 * Called with a verified back-channel logout request. End the matching sessions here.
	 * Without it the logout route answers 404.
	 */
	onLogout?: (ctx: Context<T, B>, logout: LogoutRequest) => void | Promise<void>;
}

/**
 * Route handlers returned by {@link oidc}.
 */
export interface OidcRoutes<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>> {
	/** Mount with GET. Sends the browser to the identity provider. Mount it with POST too when it is the provider's `initiate_login_uri`. */
	login: Middleware<T, B>;
	/** Mount on the path of the client's redirect URI, with GET, or with POST for the `form_post` response mode. Finishes the login and calls `onLogin`. */
	callback: Middleware<T, B>;
	/** Mount with POST on the back-channel logout URI registered at the provider. Calls `onLogout`. */
	logout: Middleware<T, B>;
}

/**
 * OpenID Connect single sign-on built on `@rabbit-company/oidc`.
 *
 * Returns three handlers to mount on routes of your choice, so they can sit behind other middleware
 * such as a rate limit. The pending login is kept in a sealed HttpOnly cookie, so no server storage
 * is needed.
 *
 * @template T - The shape of the context state.
 * @template B - The shape of the environment bindings.
 * @param {OidcOptions<T, B>} options - The client, the cookie secret and what to do after a login.
 * @returns {OidcRoutes<T, B>} - The login, callback and logout handlers.
 *
 * @example
 * ```typescript
 * import { oidc, OidcClient } from "@rabbit-company/web-middleware/oidc";
 *
 * const sso = oidc({
 *   client: new OidcClient({
 *     issuer: "https://id.example.com/realms/main",
 *     clientId: "mail",
 *     clientSecret: process.env.OIDC_CLIENT_SECRET,
 *     redirectUri: "https://mail.example.com/auth/oidc/callback",
 *   }),
 *   secret: process.env.OIDC_COOKIE_SECRET!,
 *   onLogin: async (ctx, { identity, returnTo }) => {
 *     const session = await sessions.create(identity.issuer, identity.subject, identity.sessionId);
 *     return new Response(null, { status: 303, headers: { location: returnTo, "set-cookie": session.cookie } });
 *   },
 *   onLogout: (ctx, { sessionId, subject }) => sessions.endProviderSession(sessionId, subject),
 * });
 *
 * app.get("/auth/oidc/login", sso.login);
 * app.get("/auth/oidc/callback", sso.callback);
 * app.post("/auth/oidc/logout", sso.logout);
 * ```
 */
export function oidc<T extends Record<string, unknown> = Record<string, unknown>, B extends Record<string, unknown> = Record<string, unknown>>(
	options: OidcOptions<T, B>,
): OidcRoutes<T, B> {
	const { client, loginOptions, onLogin, onError, onLogout } = options;
	const handlers = createOidcHandlers<Context<T, B>>({
		client: typeof client === "function" ? (_request, ctx) => client(ctx) : client,
		secret: options.secret,
		cookieName: options.cookieName,
		returnToParam: options.returnToParam,
		loginOptions: loginOptions && ((_request, ctx) => loginOptions(ctx)),
		onLogin: (result, _request, ctx) => onLogin(ctx, result),
		onError: onError && ((error, _request, ctx) => onError(ctx, error)),
		onLogout: onLogout && ((logout, _request, ctx) => onLogout(ctx, logout)),
	});

	return {
		login: (ctx) => handlers.login(ctx.req, ctx),
		callback: (ctx) => handlers.callback(ctx.req, ctx),
		logout: (ctx) => handlers.logout(ctx.req, ctx),
	};
}
