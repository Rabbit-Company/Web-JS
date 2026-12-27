import { beforeAll, describe, expect, it } from "bun:test";
import { Web } from "../../packages/core/src";
import { oidc, OidcClient, type OidcOptions } from "../../packages/middleware/src/oidc";
import { CLIENT_ID, CLIENT_SECRET, FakeProvider, ISSUER, REDIRECT_URI, sign, signingKey, type SigningKey } from "./oidc-provider";

const SECRET = "a cookie sealing secret that is long enough";
let key: SigningKey;

beforeAll(async () => {
	key = await signingKey("RS256");
});

type State = { tenant: string };

function setup(overrides: Partial<OidcOptions<State>> = {}, responseMode: "query" | "form_post" = "query") {
	const provider = new FakeProvider([key]);
	const client = new OidcClient({
		issuer: ISSUER,
		clientId: CLIENT_ID,
		clientSecret: CLIENT_SECRET,
		redirectUri: REDIRECT_URI,
		fetch: provider.fetch,
		responseMode,
	});
	const seen: string[] = [];
	const app = new Web<State>();
	app.use(async (ctx, next) => {
		ctx.set("tenant", "main");
		return next();
	});
	const sso = oidc<State>({
		client,
		secret: SECRET,
		onLogin: (ctx, { identity, returnTo, callbackParams }) => {
			seen.push(`login ${ctx.get("tenant")} ${identity.subject}${callbackParams.has("user") ? ` ${callbackParams.get("user")}` : ""}`);
			return ctx.redirect(returnTo, 303);
		},
		onError: (ctx, error) => {
			seen.push(`error ${ctx.get("tenant")} ${error.code}`);
			return ctx.text(error.message, 400);
		},
		onLogout: (ctx, { sessionId }) => {
			seen.push(`logout ${ctx.get("tenant")} ${sessionId}`);
		},
		...overrides,
	});
	app.get("/auth/oidc/login", sso.login);
	app.get("/auth/oidc/callback", sso.callback);
	app.post("/auth/oidc/login", sso.login);
	app.post("/auth/oidc/callback", sso.callback);
	app.post("/auth/oidc/logout", sso.logout);
	const request = (path: string, init: RequestInit = {}) => app.handle(new Request(new URL(path, "https://mail.example.com"), init));
	return { provider, request, seen };
}

function cookieOf(response: Response): string {
	return response.headers.get("set-cookie")!.split(";")[0]!;
}

describe("OIDC Middleware", () => {
	it("signs in through the provider and hands the context to onLogin", async () => {
		const { provider, request, seen } = setup();
		const started = await request("/auth/oidc/login?returnTo=%2Finbox");
		expect(started.status).toBe(302);
		expect(started.headers.get("set-cookie")).toStartWith("__Host-oidc_login=");
		const callback = provider.authorize(started.headers.get("location")!);
		const finished = await request(callback.pathname + callback.search, { headers: { cookie: cookieOf(started) } });
		expect(finished.status).toBe(303);
		expect(finished.headers.get("location")).toBe("/inbox");
		expect(finished.headers.get("set-cookie")).toContain("Max-Age=0");
		expect(seen).toEqual(["login main user-123"]);
	});

	it("hands the context to onError", async () => {
		const { request, seen } = setup();
		const response = await request("/auth/oidc/callback?code=x&state=y");
		expect(response.status).toBe(400);
		expect(seen).toEqual(["error main login_expired"]);
	});

	it("picks the client from the context and answers 404 without one", async () => {
		const provider = new FakeProvider([key]);
		const tenantClient = new OidcClient({ issuer: ISSUER, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, fetch: provider.fetch });
		const known = setup({ client: (ctx) => (ctx.get("tenant") === "main" ? tenantClient : null) });
		expect((await known.request("/auth/oidc/login")).status).toBe(302);
		const unknown = setup({ client: (ctx) => (ctx.get("tenant") === "other" ? tenantClient : null) });
		expect((await unknown.request("/auth/oidc/login")).status).toBe(404);
	});

	it("passes loginOptions from the context", async () => {
		const { request } = setup({ loginOptions: (ctx) => ({ loginHint: `${ctx.get("tenant")}@example.com` }) });
		const started = await request("/auth/oidc/login");
		expect(new URL(started.headers.get("location")!).searchParams.get("login_hint")).toBe("main@example.com");
	});

	it("verifies back-channel logout tokens and hands the context to onLogout", async () => {
		const { provider, request, seen } = setup();
		const token = await sign(key, provider.logoutClaims());
		const response = await request("/auth/oidc/logout", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ logout_token: token }),
		});
		expect(response.status).toBe(200);
		expect(seen).toEqual(["logout main session-1"]);
	});

	it("answers 404 on the logout route without onLogout", async () => {
		const { request } = setup({ onLogout: undefined });
		expect((await request("/auth/oidc/logout", { method: "POST" })).status).toBe(404);
	});

	it("finishes a form_post login and starts a login the provider initiated with a posted form", async () => {
		const { provider, request, seen } = setup({}, "form_post");
		const started = await request("/auth/oidc/login", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ iss: ISSUER, login_hint: "ana@example.com", target_link_uri: "https://mail.example.com/inbox" }),
		});
		expect(started.status).toBe(303);
		expect(started.headers.get("set-cookie")).toEndWith("SameSite=None; Secure");
		const location = new URL(started.headers.get("location")!);
		expect(location.searchParams.get("response_mode")).toBe("form_post");
		expect(location.searchParams.get("login_hint")).toBe("ana@example.com");
		const answer = provider.authorize(location.href);
		answer.searchParams.set("user", "ana");
		const finished = await request("/auth/oidc/callback", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookieOf(started) },
			body: answer.searchParams,
		});
		expect(finished.status).toBe(303);
		expect(finished.headers.get("location")).toBe("/inbox");
		expect(seen).toEqual(["login main user-123 ana"]);
	});
});
