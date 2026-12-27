export const ISSUER = "https://id.example.com/realms/main";
export const CLIENT_ID = "mail";
export const CLIENT_SECRET = "s3cret value";
export const REDIRECT_URI = "https://mail.example.com/auth/oidc/callback";

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array | string): string {
	const data = typeof bytes === "string" ? encoder.encode(bytes) : bytes;
	return Buffer.from(data).toString("base64url");
}

const PARAMS: Record<string, { generate: RsaHashedKeyGenParams | EcKeyGenParams | Algorithm; sign: AlgorithmIdentifier | RsaPssParams | EcdsaParams }> = {
	RS256: {
		generate: { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		sign: { name: "RSASSA-PKCS1-v1_5" },
	},
	PS256: {
		generate: { name: "RSA-PSS", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		sign: { name: "RSA-PSS", saltLength: 32 },
	},
	ES256: { generate: { name: "ECDSA", namedCurve: "P-256" }, sign: { name: "ECDSA", hash: "SHA-256" } },
	ES384: { generate: { name: "ECDSA", namedCurve: "P-384" }, sign: { name: "ECDSA", hash: "SHA-384" } },
	EdDSA: { generate: { name: "Ed25519" }, sign: { name: "Ed25519" } },
};

export interface SigningKey {
	alg: string;
	kid: string;
	privateKey: CryptoKey;
	jwk: Record<string, unknown>;
}

export async function signingKey(alg: keyof typeof PARAMS, kid = `${alg}-key`, modulusLength?: number): Promise<SigningKey> {
	const generate = modulusLength ? { ...(PARAMS[alg]!.generate as RsaHashedKeyGenParams), modulusLength } : PARAMS[alg]!.generate;
	const pair = (await crypto.subtle.generateKey(generate, true, ["sign", "verify"])) as CryptoKeyPair;
	const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<string, unknown>;
	delete exported.key_ops;
	delete exported.ext;
	return { alg, kid, privateKey: pair.privateKey, jwk: { ...exported, kid, use: "sig", alg } };
}

export async function sign(key: SigningKey, payload: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
	const head = base64url(JSON.stringify({ alg: key.alg, kid: key.kid, typ: "JWT", ...header }));
	const body = base64url(JSON.stringify(payload));
	const signature = new Uint8Array(await crypto.subtle.sign(PARAMS[key.alg]!.sign, key.privateKey, encoder.encode(`${head}.${body}`)));
	return `${head}.${body}.${base64url(signature)}`;
}

export function unsigned(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: "none" }): string {
	return `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}.`;
}

export function now(): number {
	return Math.floor(Date.now() / 1000);
}

export interface TokenRequest {
	headers: Headers;
	body: URLSearchParams;
}

type TokenAnswer = { status: number; body: Record<string, unknown> };

export class FakeProvider {
	keys: SigningKey[];
	metadata: Record<string, unknown>;
	requests: string[] = [];
	tokenRequests: TokenRequest[] = [];
	userinfoResponse: Record<string, unknown> = { sub: "user-123", email: "ana@example.com", email_verified: true, groups: ["mail-admins"] };
	nonce = "";
	signWith: SigningKey;
	claims: Record<string, unknown> = {};
	header: Record<string, unknown> = {};
	tokenResponse: (request: TokenRequest) => TokenAnswer | Promise<TokenAnswer> = async () => ({
		status: 200,
		body: {
			access_token: "access-token",
			token_type: "Bearer",
			expires_in: 300,
			refresh_token: "refresh-token",
			id_token: await sign(this.signWith, this.idClaims(this.nonce, this.claims), this.header),
		},
	});

	constructor(keys: SigningKey[], metadata: Record<string, unknown> = {}) {
		this.keys = keys;
		this.signWith = keys[0]!;
		this.metadata = {
			issuer: ISSUER,
			authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
			token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
			jwks_uri: `${ISSUER}/protocol/openid-connect/certs`,
			userinfo_endpoint: `${ISSUER}/protocol/openid-connect/userinfo`,
			end_session_endpoint: `${ISSUER}/protocol/openid-connect/logout`,
			id_token_signing_alg_values_supported: [...new Set(keys.map((key) => key.alg))],
			code_challenge_methods_supported: ["plain", "S256"],
			...metadata,
		};
	}

	authorize(url: string, extra: Record<string, string> = {}): URL {
		const request = new URL(url);
		this.nonce = request.searchParams.get("nonce") ?? "";
		const callback = new URL(request.searchParams.get("redirect_uri")!);
		callback.searchParams.set("code", "code-abc");
		callback.searchParams.set("state", request.searchParams.get("state") ?? "");
		for (const [name, value] of Object.entries(extra)) callback.searchParams.set(name, value);
		return callback;
	}

	fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		this.requests.push(url.pathname);
		if (url.href === `${ISSUER}/.well-known/openid-configuration`) {
			return Response.json(this.metadata);
		}
		if (url.href === this.metadata.jwks_uri) {
			return Response.json({ keys: this.keys.map((key) => key.jwk) });
		}
		if (url.href === this.metadata.token_endpoint) {
			const request = { headers: new Headers(init?.headers), body: new URLSearchParams(String(init?.body)) };
			this.tokenRequests.push(request);
			const { status, body } = await this.tokenResponse(request);
			return Response.json(body, { status });
		}
		if (url.href === this.metadata.userinfo_endpoint) {
			return Response.json(this.userinfoResponse);
		}
		return new Response("not found", { status: 404 });
	};

	idClaims(nonce: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
		const claims: Record<string, unknown> = {
			iss: ISSUER,
			aud: CLIENT_ID,
			sub: "user-123",
			iat: now(),
			exp: now() + 300,
			nonce,
			email: "Ana@Example.com",
			email_verified: true,
			name: "Ana Novak",
			preferred_username: "ana",
			sid: "session-1",
			groups: ["mail-admins", 7, "staff"],
			...extra,
		};
		for (const [name, value] of Object.entries(claims)) if (value === undefined) delete claims[name];
		return claims;
	}

	logoutClaims(extra: Record<string, unknown> = {}): Record<string, unknown> {
		const claims: Record<string, unknown> = {
			iss: ISSUER,
			aud: CLIENT_ID,
			iat: now(),
			exp: now() + 120,
			jti: crypto.randomUUID(),
			sub: "user-123",
			sid: "session-1",
			events: { "http://schemas.openid.net/event/backchannel-logout": {} },
			...extra,
		};
		for (const [name, value] of Object.entries(claims)) if (value === undefined) delete claims[name];
		return claims;
	}
}
