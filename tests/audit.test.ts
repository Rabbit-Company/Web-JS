import { afterEach, describe, expect, it, spyOn } from "bun:test";
import net from "node:net";
import { Web } from "../packages/core/src";
import type { Server } from "../packages/core/src";
import { bearerAuth } from "../packages/middleware/src/bearer-auth";
import { cache, MemoryCache } from "../packages/middleware/src/cache";
import { cors } from "../packages/middleware/src/cors";
import { csrf } from "../packages/middleware/src/csrf";
import { ipExtract } from "../packages/middleware/src/ip-extract";
import { ipRestriction } from "../packages/middleware/src/ip-restriction";
import { logger } from "../packages/middleware/src/logger";
import { rateLimit } from "../packages/middleware/src/rate-limit";

const deny = () => bearerAuth({ validate: () => false });
const get = (app: Web<any>, path: string, headers: Record<string, string> = {}) => app.handle(new Request(`http://localhost${path}`, { headers }));

let server: Server | undefined;
afterEach(async () => {
	await server?.stop();
	server = undefined;
});

/** Sends a raw HTTP request and returns everything the server answered */
function raw(port: number, request: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(port, "127.0.0.1", () => socket.write(request));
		let data = "";
		socket.on("data", (chunk) => (data += chunk));
		socket.on("close", () => resolve(data));
		socket.on("error", reject);
	});
}

/** Sends a WebSocket handshake and returns the status code of the answer */
function handshake(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(port, "127.0.0.1", () => {
			const extra = Object.entries(headers)
				.map(([name, value]) => `${name}: ${value}\r\n`)
				.join("");
			socket.write(
				`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
					`Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`,
			);
		});
		socket.once("data", (chunk) => {
			resolve(Number(chunk.toString().split(" ")[1]));
			socket.destroy();
		});
		socket.on("error", reject);
	});
}

describe("Middleware of mounted apps", () => {
	it("runs when the prefix has parameters", async () => {
		const sub = new Web();
		sub.use(deny());
		sub.get("/secret", (ctx) => ctx.text("secret"));
		const app = new Web();
		app.route("/orgs/:orgId", sub);
		app.scope("/teams/:team", (team) => {
			team.use("/admin/*", deny());
			team.get("/admin/x", (ctx) => ctx.text("secret"));
			team.get("/open", (ctx) => ctx.text(`open ${ctx.params.team}`));
		});

		expect((await get(app, "/orgs/5/secret")).status).toBe(401);
		expect((await get(app, "/teams/a/admin/x")).status).toBe(401);
		expect(await (await get(app, "/teams/a/open")).text()).toBe("open a");
	});

	it("runs when apps with parameters are nested", async () => {
		const inner = new Web();
		inner.use("/:item", async (ctx, next) => {
			ctx.header("x-seen", `${ctx.params.org} ${ctx.params.item}`);
			return next();
		});
		inner.get("/:item", (ctx) => ctx.text("ok"));
		const middle = new Web();
		middle.route("/items", inner);
		const app = new Web();
		app.route("/orgs/:org", middle);

		expect((await get(app, "/orgs/5/items/7")).headers.get("x-seen")).toBe("5 7");
	});

	it("runs when the prefix ends with a wildcard", async () => {
		const sub = new Web();
		sub.use("/x", deny());
		sub.get("/x", (ctx) => ctx.text("secret"));
		const app = new Web();
		app.route("/any/*", sub);
		expect((await get(app, "/any/thing")).status).toBe(401);
	});

	it("runs when its path has no leading slash", async () => {
		const sub = new Web();
		sub.use("admin/*", deny());
		sub.get("admin/x", (ctx) => ctx.text("secret"));
		const app = new Web();
		app.route("/api", sub);
		expect((await get(app, "/api/admin/x")).status).toBe(401);
		expect(app.getMiddlewares()[0]!.path).toBe("/api/admin/*");
	});

	it("does not run for paths outside the prefix", async () => {
		const sub = new Web();
		sub.use(deny());
		const app = new Web();
		app.route("/orgs/:orgId", sub);
		app.get("/orgs", (ctx) => ctx.text("list"));
		app.get("/other/5", (ctx) => ctx.text("other"));
		expect((await get(app, "/orgs")).status).toBe(200);
		expect((await get(app, "/other/5")).status).toBe(200);
	});
});

describe("Percent-encoded paths", () => {
	it("do not avoid middleware", async () => {
		const app = new Web();
		app.use("/users/admin", deny());
		app.use("/files/private/*", deny());
		app.get("/users/:name", (ctx) => ctx.text(ctx.params.name!));
		app.get("/files/*", (ctx) => ctx.text("file"));

		for (const path of ["/users/admin", "/users/%61dmin", "/files/private/k", "/files/%70rivate/k", "/files/private%2Fk", "//files/%70rivate/k"]) {
			expect((await get(app, path)).status).toBe(401);
		}
		expect(await (await get(app, "/users/j%C3%A1n")).text()).toBe("ján");
		expect((await get(app, "/users/%E0%A4")).status).toBe(200);
	});
});

describe("Parameters with the same name", () => {
	it("keep the value of the path they are used in", async () => {
		const seen: string[] = [];
		const app = new Web();
		app.use(async (ctx, next) => {
			(ctx.params as Record<string, string>).added = "yes";
			return next();
		});
		app.use("/orgs/:id/*", async (ctx, next) => {
			seen.push(`before ${ctx.params.id} ${ctx.params["*"]}`);
			const response = await next();
			seen.push(`after ${ctx.params.id}`);
			return response;
		});
		app.get("/orgs/:orgId/users/:id", (ctx) => ctx.json(ctx.params));

		const params = (await (await get(app, "/orgs/1/users/2")).json()) as Record<string, string>;
		expect(params).toMatchObject({ orgId: "1", id: "2", added: "yes" });
		expect(seen).toEqual(["before 1 users/2", "after 1"]);
	});
});

describe("Route-level middleware", () => {
	for (const withGlobal of [false, true]) {
		const name = withGlobal ? "with global middleware" : "without global middleware";

		it(`stops the request when it returns nothing, ${name}`, async () => {
			const app = new Web();
			if (withGlobal) app.use(async (_, next) => next());
			let reached = false;
			app.get(
				"/secret/:id",
				() => undefined as any,
				(ctx) => {
					reached = true;
					return ctx.text("secret");
				},
			);
			expect((await get(app, "/secret/1")).status).toBe(500);
			expect(reached).toBe(false);
		});

		it(`gets the response from next(), ${name}`, async () => {
			const app = new Web();
			if (withGlobal) app.use(async (_, next) => next());
			app.get(
				"/x",
				async (_, next) => {
					const response = (await next()) as Response;
					response.headers.set("x-after", "1");
					return response;
				},
				(ctx) => ctx.text("ok"),
			);
			const res = await get(app, "/x");
			expect(await res.text()).toBe("ok");
			expect(res.headers.get("x-after")).toBe("1");
		});
	}
});

describe("Request handling", () => {
	it("passes errors of the not found handler to onError", async () => {
		const app = new Web();
		app.onNotFound(() => {
			throw new Error("boom");
		});
		expect((await get(app, "/missing")).status).toBe(500);
		app.onError((err, ctx) => ctx.text(err.message, 503));
		const res = await get(app, "/missing");
		expect(res.status).toBe(503);
		expect(await res.text()).toBe("boom");
	});

	it("does not remember paths of methods without routes", async () => {
		const app = new Web();
		app.get("/x", (ctx) => ctx.text("x"));
		for (let i = 0; i < 1000; i++) await app.handle(new Request(`http://localhost/r${i}`, { method: "PROPFIND" }));
		expect((app as any).routeMatchCache.size).toBeLessThanOrEqual(500);
	});

	it("gives handlers the Cloudflare environment", async () => {
		const app = new Web<Record<string, unknown>, { KEY: string }>();
		app.get("/env", (ctx) => ctx.text(ctx.env.KEY));
		expect(await (await app.handleCloudflare(new Request("http://localhost/env"), { KEY: "value" })).text()).toBe("value");
	});

	it("resolves dot segments when the Host header is malformed", async () => {
		const app = new Web();
		app.get("/public/*", (ctx) => ctx.text(`file ${ctx.params["*"]}`));
		app.get("/admin", (ctx) => ctx.text("admin page"));
		server = await app.listen({ port: 0, hostname: "127.0.0.1" });

		for (const path of ["/public/../admin", "/public/%2e%2e/admin?x=/../y", "/public/./../admin"]) {
			expect(await raw(server.port!, `GET ${path} HTTP/1.1\r\nHost: a/b\r\nConnection: close\r\n\r\n`)).toEndWith("admin page");
		}
		expect(await raw(server.port!, "GET /public/..a/.b HTTP/1.1\r\nHost: a/b\r\nConnection: close\r\n\r\n")).toEndWith("file ..a/.b");
	});
});

describe("WebSocket upgrades", () => {
	it("run the route's own handlers", async () => {
		const app = new Web();
		app.websocket({ message() {} });
		const auth = bearerAuth({ validate: (token) => token === "valid" });
		app.get("/guarded", auth, (ctx) => ctx.text("upgrade required", 426));
		app.get("/guard-only", auth);
		app.get("/handler", (ctx) => (ctx.req.headers.get("authorization") ? new Response(null, { status: 101 }) : ctx.text("no", 403)));
		app.get("/plain", (ctx) => ctx.text("use a WebSocket"));
		app.get("/throws", () => {
			throw new Error("boom");
		});
		server = await app.listen({ port: 0, hostname: "127.0.0.1" });
		const port = server.port!;
		const valid = { Authorization: "Bearer valid" };

		expect(await handshake(port, "/guarded")).toBe(401);
		expect(await handshake(port, "/guarded", valid)).toBe(101);
		expect(await handshake(port, "/guard-only")).toBe(401);
		expect(await handshake(port, "/guard-only", valid)).toBe(101);
		expect(await handshake(port, "/handler")).toBe(403);
		expect(await handshake(port, "/handler", valid)).toBe(101);
		expect(await handshake(port, "/plain")).toBe(101);
		expect(await handshake(port, "/throws")).toBe(500);
		expect(await handshake(port, "/no-route")).toBe(101);
	});

	it("are refused with the handler's answer when a middleware does not return it", async () => {
		const app = new Web();
		app.websocket({ message() {} });
		app.use(async (_, next) => {
			await next();
		});
		app.get("/ws", (ctx) => ctx.text("no", 401));
		server = await app.listen({ port: 0, hostname: "127.0.0.1" });
		expect(await handshake(server.port!, "/ws")).toBe(401);
	});

	it("from other sites are refused by csrf()", async () => {
		const app = new Web();
		app.websocket({ message() {} });
		app.use(csrf({ origin: "https://partner.example" }));
		app.get("/ws", (ctx) => ctx.text("upgrade required", 426));
		server = await app.listen({ port: 0, hostname: "127.0.0.1" });
		const port = server.port!;

		expect(await handshake(port, "/ws", { Origin: "https://evil.example" })).toBe(403);
		expect(await handshake(port, "/ws", { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).toBe(403);
		expect(await handshake(port, "/ws", { Origin: "null" })).toBe(403);
		expect(await handshake(port, "/ws", { Origin: `http://127.0.0.1:${port}` })).toBe(101);
		expect(await handshake(port, "/ws", { Origin: `https://127.0.0.1:${port}` })).toBe(101);
		expect(await handshake(port, "/ws", { Origin: "https://app.example", "Sec-Fetch-Site": "same-origin" })).toBe(101);
		expect(await handshake(port, "/ws", { Origin: "https://partner.example" })).toBe(101);
		expect(await handshake(port, "/ws")).toBe(101);
	});
});

describe("Rate limits", () => {
	const allowed = async (count: number, request: (i: number) => Promise<Response>) => {
		let ok = 0;
		for (let i = 0; i < count; i++) if ((await request(i)).status === 200) ok++;
		return ok;
	};

	it("are shared by all values of a route parameter", async () => {
		const app = new Web();
		app.use(rateLimit({ max: 3 }));
		app.get("/verify/:code", (ctx) => ctx.text("no"));
		app.get("/other/:code", (ctx) => ctx.text("no"));
		expect(await allowed(10, (i) => get(app, `/verify/${i}`))).toBe(3);
		expect(await allowed(10, (i) => get(app, `/other/${i}`))).toBe(3);
	});

	it("count IPv6 clients by their /64 network", async () => {
		const app = new Web();
		app.use(async (ctx, next) => {
			ctx.clientIp = ctx.req.headers.get("x-ip")!;
			return next();
		});
		app.use(rateLimit({ max: 3 }));
		app.get("/login", (ctx) => ctx.text("no"));
		const from = (ip: string) => get(app, "/login", { "x-ip": ip });

		expect(await allowed(10, (i) => from(`2001:db8:1:1::${i}`))).toBe(3);
		expect(await allowed(10, (i) => from(`2001:DB8:1:2:0:0:0:${i}`))).toBe(3);
		expect(await allowed(10, (i) => from(`203.0.113.${i}`))).toBe(10);
		expect(await allowed(10, (i) => from(`::ffff:198.51.100.${i}`))).toBe(10);
		expect(await allowed(5, (i) => from(i % 2 ? "192.0.2.1" : "::ffff:192.0.2.1"))).toBe(3);
	});

	it("cannot be avoided with a malformed Host header", async () => {
		const app = new Web();
		app.websocket({ message() {} });
		app.use(rateLimit({ max: 3 }));
		app.get("/login", (ctx) => ctx.text("no"));
		server = await app.listen({ port: 0, hostname: "127.0.0.1" });
		const port = server.port!;

		const statuses: string[] = [];
		for (let i = 0; i < 6; i++) {
			statuses.push((await raw(port, `GET /login?i=${i} HTTP/1.1\r\nHost: a/b\r\nConnection: close\r\n\r\n`)).split(" ")[1]!);
		}
		expect(statuses).toEqual(["200", "200", "200", "429", "429", "429"]);
	});
});

describe("Cache", () => {
	const settle = () => Bun.sleep(5);

	it("does not share responses between users identified by other headers", async () => {
		for (const header of ["x-api-key", "x-auth-token", "x-access-token", "x-burrowgate-session-assertion", "x-burrowgate-authenticated-user"]) {
			const app = new Web();
			app.use(cache());
			app.get("/me", (ctx) => ctx.text(ctx.req.headers.get(header) ?? "nobody"));
			await get(app, "/me", { [header]: "alice" });
			await settle();
			expect(await (await get(app, "/me", { [header]: "bob" })).text()).toBe("bob");
			expect(await (await get(app, "/me")).text()).toBe("nobody");
		}
	});

	it("respects the Vary header of responses", async () => {
		const app = new Web();
		app.use(cache());
		app.get("/hello", (ctx) => ctx.text(ctx.req.headers.get("accept-language") ?? "none", 200, { Vary: "Accept-Language" }));
		app.get("/any", (ctx) => ctx.text("any", 200, { Vary: "*" }));

		await get(app, "/hello", { "accept-language": "sl" });
		await settle();
		expect((await get(app, "/hello", { "accept-language": "sl" })).headers.get("x-cache-status")).toBe("HIT");
		expect(await (await get(app, "/hello", { "accept-language": "en" })).text()).toBe("en");
		await settle();
		expect(await (await get(app, "/hello")).text()).toBe("none");

		await get(app, "/any");
		await settle();
		expect((await get(app, "/any")).headers.get("x-cache-status")).toBe("MISS");
	});

	it("does not give one origin the CORS headers of another", async () => {
		const app = new Web();
		app.use(cors({ origin: ["https://a.test", "https://b.test"] }));
		app.use(cache());
		app.get("/data", (ctx) => ctx.text("data"));
		for (const origin of ["https://a.test", "https://b.test"]) {
			expect((await get(app, "/data", { Origin: origin })).headers.get("access-control-allow-origin")).toBe(origin);
			await settle();
		}
	});

	it("excludes every spelling of an excluded path", async () => {
		const app = new Web();
		app.use(cache({ excludePaths: ["/api/private", /secret/g] }));
		app.get("/api/*", (ctx) => ctx.text("private"));
		app.get("/secret", (ctx) => ctx.text("secret"));
		for (const path of ["/api/private/x", "//api/private/x", "/api/%70rivate/x", "/secret", "/secret", "/secret"]) {
			expect((await get(app, path)).headers.get("x-cache-status")).toBeNull();
			await settle();
		}
	});

	it("does not store headers a wrapper adds while the body is being read", async () => {
		// Reading a body takes longer on Node.js and Deno than on Bun, so the wrapper continues before it is done
		const arrayBuffer = Response.prototype.arrayBuffer;
		const slow = spyOn(Response.prototype, "arrayBuffer").mockImplementation(async function (this: Response) {
			await Bun.sleep(5);
			return arrayBuffer.call(this);
		});
		try {
			const storage = new MemoryCache();
			const set = spyOn(storage, "set");
			const cached = cache({ storage });
			const app = new Web();
			let calls = 0;
			app.get(
				"/x",
				async (ctx, next) => {
					const response = (await cached(ctx, next)) as Response;
					response.headers.set("Vary", "Cookie, Authorization");
					response.headers.set("X-Request-Id", "1");
					return response;
				},
				(ctx) => ctx.text(`call ${++calls}`, 200, { "X-Route": "yes" }),
			);
			await get(app, "/x");
			await Bun.sleep(30);
			const second = await get(app, "/x");
			expect(second.headers.get("x-cache-status")).toBe("HIT");
			expect(await second.text()).toBe("call 1");

			const { headers } = set.mock.calls[0]![1];
			expect(headers["x-route"]).toBe("yes");
			expect(headers["x-request-id"]).toBeUndefined();
			expect(headers["vary"]).toBeUndefined();
		} finally {
			slow.mockRestore();
		}
	});

	it("keeps the path separable from the vary part of a key", async () => {
		const storage = new MemoryCache();
		const keys: string[] = [];
		const set = storage.set.bind(storage);
		storage.set = (key, ...rest) => {
			keys.push(key);
			return set(key, ...rest);
		};
		const app = new Web();
		app.use(cache({ storage, keyGenerator: (ctx) => new URL(ctx.req.url).pathname }));
		app.get("/", (ctx) => ctx.text("home"));
		await get(app, "/", { Accept: "text/html" });
		await Bun.sleep(10);
		expect(keys.map((key) => key.split("?")[0])).toEqual(["/"]);
	});

	it("does not mix up query strings and vary headers in its keys", async () => {
		const app = new Web();
		app.use(cache());
		app.get("/x", (ctx) => ctx.text(ctx.query().get("vary") ?? "none"));
		await get(app, "/x?vary=accept:text/html");
		await settle();
		expect(await (await get(app, "/x", { accept: "text/html" })).text()).toBe("none");
	});

	it("can't be skipped with a request header", async () => {
		let runs = 0;
		const app = new Web();
		app.use(cache());
		app.get("/x", (ctx) => ctx.text(String(++runs)));
		for (let i = 0; i < 4; i++) {
			await get(app, "/x", { "x-cache-bypass": "revalidation" });
			await settle();
		}
		expect(runs).toBe(1);
	});

	it("keeps binary bodies intact", async () => {
		const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0xff, 0xd8, 0x00, 0xfe]);
		for (const type of ["image/png", "application/wasm"]) {
			const app = new Web();
			app.use(cache());
			app.get("/file", () => new Response(bytes, { headers: { "content-type": type } }));
			for (const status of ["MISS", "HIT"]) {
				const res = await get(app, "/file");
				expect(res.headers.get("x-cache-status")).toBe(status);
				expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
				await settle();
			}
		}
	});
});

describe("Logger", () => {
	it("waits for an async skip function", async () => {
		const messages: string[] = [];
		const app = new Web();
		const log = { log: (_: number, message: string) => messages.push(message) } as any;
		app.use(logger({ logger: log, skip: async (ctx) => ctx.req.url.endsWith("/quiet") }));
		app.get("/*", (ctx) => ctx.text("ok"));
		await get(app, "/quiet");
		expect(messages).toHaveLength(0);
		await get(app, "/loud");
		expect(messages).toHaveLength(2);
	});

	it("leaves credentials out of logged headers", async () => {
		const entries: any[] = [];
		const app = new Web();
		app.use(logger({ preset: "detailed", logger: { log: (_: number, __: string, data: unknown) => entries.push(data) } as any }));
		app.get("/", (ctx) => ctx.text("ok"));
		await get(app, "/", { "x-burrowgate-session-assertion": "s", "x-burrowgate-signature": "s", "x-auth-token": "s", accept: "a/b" });
		expect(entries[0].request.headers).toEqual({ accept: "a/b" });
	});
});

describe("IP restriction", () => {
	it("warns about entries that can never match", () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			ipRestriction({ mode: "blacklist", ips: ["203.0.113.0/24", "::1", "fc00::/7", "10.0.0.1", "::ffff:10.0.0.1"] });
			expect(warn).toHaveBeenCalledTimes(0);
			ipRestriction({ mode: "blacklist", ips: ["203.0.113.0/", "203.0.113.0/33", "203.0.113.300", "::/129", "example.com"] });
			expect(warn).toHaveBeenCalledTimes(5);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("Node.js response streaming", () => {
	async function serve(app: Web, run: (port: number, response: () => any) => Promise<void>) {
		const { createServer } = await import("node:http");
		let response: any;
		const node = createServer((req, res) => {
			response = res;
			app.handleNode(req, res);
		});
		await new Promise<void>((resolve) => node.listen(0, "127.0.0.1", resolve));
		try {
			await run((node.address() as { port: number }).port, () => response);
		} finally {
			node.closeAllConnections();
			await new Promise((resolve) => node.close(resolve));
		}
	}

	it("stops reading the body when the client disconnects", async () => {
		const app = new Web();
		let cancelled = false;
		app.get("/events", () => {
			return new Response(
				new ReadableStream({
					start: (controller) => controller.enqueue(new TextEncoder().encode("hello")),
					cancel() {
						cancelled = true;
					},
				}),
			);
		});
		await serve(app, async (port) => {
			const socket = net.connect(port, "127.0.0.1", () => socket.write("GET /events HTTP/1.1\r\nHost: x\r\n\r\n"));
			await new Promise((resolve) => socket.once("data", resolve));
			socket.destroy();
			for (let i = 0; i < 100 && !cancelled; i++) await Bun.sleep(10);
			expect(cancelled).toBe(true);
		});
	});

	it("sends large bodies completely", async () => {
		const app = new Web();
		let chunks = 0;
		app.get("/large", () => {
			return new Response(
				new ReadableStream({
					pull(controller) {
						controller.enqueue(new Uint8Array(65536).fill(7));
						if (++chunks === 200) controller.close();
					},
				}),
			);
		});
		await serve(app, async (port) => {
			const body = new Uint8Array(await (await fetch(`http://127.0.0.1:${port}/large`)).arrayBuffer());
			expect(body.length).toBe(200 * 65536);
			expect(body.every((byte) => byte === 7)).toBe(true);
		});
	});
});

describe("Encoded spellings of a route", () => {
	it("reach the same route, not a parameter route next to it", async () => {
		const app = new Web();
		app.get("/files/secret", deny(), (ctx) => ctx.text("secret"));
		app.get("/files/:name", (ctx) => ctx.text(`public ${ctx.params.name}`));
		app.get("/caf\u00e9", (ctx) => ctx.text("coffee"));

		for (const path of ["/files/secret", "/files/%73ecret", "/files/secre%74", "//files/%73%65%63%72%65%74/"]) {
			expect((await get(app, path)).status).toBe(401);
		}
		expect(await (await get(app, "/files/other")).text()).toBe("public other");
		expect(await (await get(app, "/files/a%2Fb")).text()).toBe("public a/b");
		expect(await (await get(app, "/caf%C3%A9")).text()).toBe("coffee");
		expect((await get(app, "/files/%E0%A4%A")).status).toBe(200);
	});

	it("are guarded on WebSocket upgrades as well", async () => {
		const app = new Web();
		app.websocket({ message() {} });
		app.get("/ws", deny(), (ctx) => ctx.text("use a WebSocket", 426));
		server = await app.listen({ port: 0, hostname: "127.0.0.1" });

		expect(await handshake(server.port, "/ws")).toBe(401);
		expect(await handshake(server.port, "/%77s")).toBe(401);
	});
});

describe("Request URLs", () => {
	/** A request as some runtimes report it: with the URL exactly as it was sent */
	const rawRequest = (url: string, method = "GET") => ({ url, method, headers: new Headers() }) as unknown as Request;

	it("have their dot segments resolved in absolute URLs too", async () => {
		const app = new Web();
		app.use("/admin/*", deny());
		app.get("/admin/*", (ctx) => ctx.text("admin"));
		app.get("/public/*", (ctx) => ctx.text(`public ${ctx.params["*"]}`));

		for (const path of ["/public/../admin/x", "/public/%2e%2e/admin/x", "/public/.%2E/admin/x", "/public\\..\\admin\\x", "/public/./../admin/x?a=1"]) {
			expect((await app.handle(rawRequest(`http://localhost:3000${path}`))).status).toBe(401);
		}
		expect(await (await app.handle(rawRequest("http://localhost:3000/public/a/../b"))).text()).toBe("public b");
		expect(await (await app.handle(rawRequest("http://localhost:3000/public/a..b/c"))).text()).toBe("public a..b/c");
	});

	it("keep a query that starts inside a malformed host out of the path", async () => {
		const app = new Web();
		app.get("/", (ctx) => ctx.text(`root ${ctx.query().get("q")}`));
		app.get("/admin/x", (ctx) => ctx.text("admin"));

		expect(await (await app.handle(rawRequest("http://host?q=1/admin/x"))).text()).toBe("root 1/admin/x");
		expect(await (await app.handle(rawRequest("http://host#/admin/x"))).text()).toBe("root null");
		expect(await (await app.handle(rawRequest("http://host"))).text()).toBe("root null");
	});

	it("are refused by the Deno adapter when the Host header is malformed", async () => {
		const app = new Web();
		app.get("/admin/x", (ctx) => ctx.text("admin"));
		const request = (host: string | null, url: string) =>
			({ url, method: "GET", headers: new Headers(host === null ? {} : { "X-Test-Host": host }) }) as unknown as Request;
		const withHost = (host: string | null, url: string) => {
			const req = request(host, url);
			const headers = req.headers;
			(req as any).headers = { get: (name: string) => (name.toLowerCase() === "host" ? host : headers.get(name)), has: () => false, forEach: () => {} };
			return req;
		};

		// Deno builds this URL for "GET /public/x" with the Host header "h/admin/x?"
		expect((await app.handleDeno(withHost("h/admin/x?", "http://h/admin/x?/public/x"), {})).status).toBe(400);
		expect((await app.handleDeno(withHost('evil"', 'http://evil"/admin/x'), {})).status).toBe(400);
		for (const host of ["example.com", "example.com:8443", "[::1]:3000", "127.0.0.1", null]) {
			expect((await app.handleDeno(withHost(host, "http://example.com/admin/x"), {})).status).toBe(200);
		}
	});

	it("answer 404 to methods named like object properties", async () => {
		const app = new Web();
		const errors: unknown[] = [];
		app.onError((error) => {
			errors.push(error);
			return new Response("error", { status: 500 });
		});
		app.get("/a/b", (ctx) => ctx.text("ok"));

		for (const method of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
			expect((await app.handle(rawRequest("http://localhost/a/b", method))).status).toBe(404);
			expect((await app.handle(rawRequest("http://localhost/", method))).status).toBe(404);
		}
		expect(errors).toHaveLength(0);
	});
});

describe("Cache and partial responses", () => {
	it("does not store the answer to a Range request", async () => {
		const app = new Web();
		const data = "0123456789";
		app.use(cache({ storage: new MemoryCache(), shouldCache: () => true }));
		app.get("/file", (ctx) =>
			ctx.req.headers.has("range") ? new Response(data.slice(0, 1), { status: 206, headers: { "Content-Range": "bytes 0-0/10" } }) : new Response(data),
		);
		app.get("/odd", () => new Response("0", { headers: { "Content-Range": "bytes 0-0/10" } }));

		expect((await get(app, "/file", { Range: "bytes=0-0" })).status).toBe(206);
		await Bun.sleep(10);
		const whole = await get(app, "/file");
		expect(whole.status).toBe(200);
		expect(await whole.text()).toBe(data);

		await get(app, "/odd");
		await Bun.sleep(10);
		expect((await get(app, "/odd")).headers.get("x-cache-status")).toBe("MISS");
	});

	it("keeps responses with a max-age longer than a timer can wait", async () => {
		const app = new Web();
		let calls = 0;
		app.use(cache({ storage: new MemoryCache() }));
		app.get("/asset", () => new Response(`v${++calls}`, { headers: { "Cache-Control": "public, max-age=31536000" } }));

		await get(app, "/asset");
		await Bun.sleep(30);
		const second = await get(app, "/asset");
		expect(second.headers.get("x-cache-status")).toBe("HIT");
		expect(await second.text()).toBe("v1");
	});

	it("serves responses without a body", async () => {
		const app = new Web();
		app.use(cache({ storage: new MemoryCache() }));
		app.get("/empty", () => new Response(null, { status: 204 }));

		expect((await get(app, "/empty")).status).toBe(204);
		await Bun.sleep(10);
		const second = await get(app, "/empty");
		expect(second.status).toBe(204);
		expect(second.headers.get("x-cache-status")).toBe("HIT");
		expect(second.body).toBeNull();
	});
});

describe("CORS behind a cache", () => {
	it("allows every origin on a response cached from a request without an Origin header", async () => {
		const app = new Web();
		app.use(cache({ storage: new MemoryCache() }));
		app.use(cors());
		app.get("/data", (ctx) => ctx.json({ ok: true }));

		await get(app, "/data");
		await Bun.sleep(10);
		const crossOrigin = await get(app, "/data", { Origin: "https://app.example" });
		expect(crossOrigin.headers.get("x-cache-status")).toBe("HIT");
		expect(crossOrigin.headers.get("access-control-allow-origin")).toBe("*");
	});

	it("does not serve a response cached for no origin to an allowed one", async () => {
		const app = new Web();
		app.use(cache({ storage: new MemoryCache() }));
		app.use(cors({ origin: ["https://app.example"] }));
		app.get("/data", (ctx) => ctx.json({ ok: true }));

		await get(app, "/data");
		await Bun.sleep(10);
		const crossOrigin = await get(app, "/data", { Origin: "https://app.example" });
		expect(crossOrigin.headers.get("access-control-allow-origin")).toBe("https://app.example");

		await Bun.sleep(10);
		const other = await get(app, "/data", { Origin: "https://evil.example" });
		expect(other.headers.get("access-control-allow-origin")).toBeNull();
	});
});

describe("IP restriction entries", () => {
	const visit = (ips: string[], ip: string) => {
		const app = new Web();
		app.use(async (ctx, next) => {
			ctx.clientIp = ip;
			return next();
		});
		app.use(ipRestriction({ mode: "whitelist", ips }));
		app.get("/", (ctx) => ctx.text("in"));
		return get(app, "/");
	};

	it("that are mistyped match nothing", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect((await visit(["10.0.0/8"], "::1")).status).toBe(403);
			expect((await visit(["foo/8"], "f00::1")).status).toBe(403);
			expect((await visit(["10.0.0.0/33"], "10.0.0.1")).status).toBe(403);
			expect((await visit(["10.0.0/8", "192.168.0.0/16"], "192.168.1.1")).status).toBe(200);
			expect(warn).toHaveBeenCalledTimes(4);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("Paths without a route", () => {
	it("run the middleware before the not found handler answers", async () => {
		const app = new Web();
		const seen: number[] = [];
		app.use(async (ctx, next) => {
			ctx.clientIp = "203.0.113.7";
			ctx.set("user", "ana");
			const response = (await next()) as Response;
			seen.push(response.status);
			return response;
		});
		app.use("/admin/*", deny());
		app.onNotFound((ctx) => ctx.text(`page for ${ctx.get("user")} at ${ctx.clientIp}, route ${ctx.route}`, 404));
		app.get("/home", (ctx) => ctx.text("home"));

		expect((await get(app, "/admin/panel")).status).toBe(401);
		expect((await get(app, "/%61dmin/panel")).status).toBe(401);
		const missing = await get(app, "/nothing/here");
		expect(missing.status).toBe(404);
		expect(await missing.text()).toBe("page for ana at 203.0.113.7, route undefined");
		expect((await app.handle(new Request("http://localhost/home", { method: "POST" }))).status).toBe(404);
		expect(seen).toEqual([401, 401, 404, 404]);
	});

	it("answer 404 without a not found handler, and without any middleware for the path", async () => {
		const app = new Web();
		let ran = 0;
		app.use("/api/*", async (_ctx, next) => {
			ran++;
			return next();
		});

		const inside = await get(app, "/api/unknown");
		expect(inside.status).toBe(404);
		expect(await inside.text()).toBe("Not Found");
		expect((await get(app, "/elsewhere")).status).toBe(404);
		expect(ran).toBe(1);
	});

	it("share one rate limit, whatever path is asked for", async () => {
		const app = new Web();
		app.use(rateLimit({ max: 2, keyGenerator: () => "client", enableCleanup: false }));
		app.get("/known", (ctx) => ctx.text("ok"));

		const statuses: number[] = [];
		for (const path of ["/a", "/b", "/c", "/d/e"]) statuses.push((await get(app, path)).status);
		expect(statuses).toEqual([404, 404, 429, 429]);
		expect((await get(app, "/known")).status).toBe(200);
	});

	it("do not remember middleware for made up methods", async () => {
		const app = new Web();
		app.use(async (_ctx, next) => next());
		app.get("/a", (ctx) => ctx.text("ok"));

		for (let i = 0; i < 50; i++) {
			const request = { url: "http://localhost/a", method: `METHOD${i}`, headers: new Headers() } as unknown as Request;
			expect((await app.handle(request)).status).toBe(404);
		}
		expect((app as any).methodMiddlewareCache.size).toBe(0);
	});
});

describe("Client IP from proxy headers", () => {
	it("is not taken from headers when the proxy can't be checked", async () => {
		const app = new Web();
		app.use(ipExtract({ trustProxy: true, trustedProxies: ["10.0.0.0/8"], trustedHeaders: ["x-forwarded-for", "x-real-ip"] }));
		app.get("/", (ctx) => ctx.text(String(ctx.clientIp)));

		// app.handle() knows no connection IP, unlike listen() and the runtime handlers
		const spoofed = await get(app, "/", { "X-Forwarded-For": "198.51.100.1", "X-Real-IP": "198.51.100.1" });
		expect(await spoofed.text()).toBe("undefined");
	});

	it("is still taken from a trusted proxy", async () => {
		const app = new Web();
		app.use(async (ctx, next) => {
			ctx.clientIp = "10.0.0.5";
			return next();
		});
		app.use(ipExtract({ trustProxy: true, trustedProxies: ["10.0.0.0/8"], trustedHeaders: ["x-forwarded-for"] }));
		app.get("/", (ctx) => ctx.text(String(ctx.clientIp)));

		expect(await (await get(app, "/", { "X-Forwarded-For": "198.51.100.1" })).text()).toBe("198.51.100.1");
	});
});

describe("Cache size limit", () => {
	const big = "x".repeat(2 * 1024 * 1024);

	it("does not store responses larger than 1 MB by default", async () => {
		const app = new Web();
		const storage = new MemoryCache();
		app.use(cache({ storage }));
		app.get("/big", () => new Response(big));
		app.get("/small", () => new Response("small"));

		for (let i = 0; i < 3; i++) {
			const response = await get(app, `/big?n=${i}`);
			expect((await response.text()).length).toBe(big.length);
		}
		await get(app, "/small");
		await Bun.sleep(20);
		expect(await storage.size()).toBe(1);
		expect((await get(app, "/big?n=0")).headers.get("x-cache-status")).toBe("MISS");
		expect((await get(app, "/small")).headers.get("x-cache-status")).toBe("HIT");
	});

	it("stops reading a streamed body at the limit, and still sends all of it", async () => {
		const app = new Web();
		const storage = new MemoryCache();
		app.use(cache({ storage, maxBodySize: 1000, generateETags: false }));
		app.get("/stream", () => {
			let sent = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (sent++ < 50) controller.enqueue(new Uint8Array(100).fill(65));
					else controller.close();
				},
			});
			return new Response(body);
		});

		expect((await (await get(app, "/stream")).arrayBuffer()).byteLength).toBe(5000);
		await Bun.sleep(20);
		expect(await storage.size()).toBe(0);
	});

	it("stores larger responses when the limit is raised", async () => {
		const app = new Web();
		app.use(cache({ storage: new MemoryCache(), maxBodySize: 4 * 1024 * 1024, maxETagBodySize: 4 * 1024 * 1024 }));
		app.get("/big", () => new Response(big));

		await (await get(app, "/big")).text();
		await Bun.sleep(30);
		const second = await get(app, "/big");
		expect(second.headers.get("x-cache-status")).toBe("HIT");
		expect((await second.text()).length).toBe(big.length);
	});
});
