import { describe, expect, it } from "bun:test";
import { Web } from "../packages/core/src";

describe("Request isolation", () => {
	it("gives every request its own params object", async () => {
		const app = new Web();
		app.get("/users/:id", (ctx) => {
			const seen = (ctx.params as Record<string, string>).role ?? "none";
			(ctx.params as Record<string, string>).role = "admin";
			return ctx.text(seen);
		});

		for (let i = 0; i < 3; i++) {
			const res = await app.handle(new Request("http://localhost/users/1"));
			expect(await res.text()).toBe("none");
		}
	});

	it("keeps params from a wildcard fallback separate", async () => {
		const app = new Web();
		app.get("/files/*", (ctx) => {
			const seen = ctx.params["*"];
			ctx.params["*"] = "changed";
			return ctx.text(seen ?? "");
		});

		expect(await (await app.handle(new Request("http://localhost/files/a/b"))).text()).toBe("a/b");
		expect(await (await app.handle(new Request("http://localhost/files/a/b"))).text()).toBe("a/b");
	});

	it("does not return the cached match object from match()", () => {
		const app = new Web();
		app.get("/users/:id", (ctx) => ctx.text("ok"));

		const first = app.match("GET", "/users/7")!;
		first.params.id = "changed";
		expect(app.match("GET", "/users/7")!.params.id).toBe("7");
	});

	it("gives every request its own query object", async () => {
		const app = new Web();
		app.get("/search", (ctx) => {
			const query = ctx.query();
			const seen = query.get("injected") ?? "none";
			query.set("injected", "yes");
			return ctx.text(seen);
		});

		for (const url of ["http://localhost/search?q=a", "http://localhost/search?q=a", "http://localhost/search", "http://localhost/search"]) {
			expect(await (await app.handle(new Request(url))).text()).toBe("none");
		}
	});

	it("returns the same query object within one request", async () => {
		const app = new Web();
		app.use(async (ctx, next) => {
			ctx.query().set("from", "middleware");
			return next();
		});
		app.get("/q", (ctx) => ctx.text(`${ctx.query().get("from")} ${ctx.query().get("a")}`));

		expect(await (await app.handle(new Request("http://localhost/q?a=1"))).text()).toBe("middleware 1");
	});
});

describe("Body parsing", () => {
	const app = new Web();
	app.post("/echo", async (ctx) => ctx.json({ got: await ctx.body() }));
	const post = (type: string, body: string) => app.handle(new Request("http://localhost/echo", { method: "POST", headers: { "content-type": type }, body }));

	it("parses JSON for application/json with parameters and +json types", async () => {
		expect(await (await post("application/json; charset=utf-8", '{"a":1}')).json()).toEqual({ got: { a: 1 } });
		expect(await (await post("Application/JSON", '{"a":2}')).json()).toEqual({ got: { a: 2 } });
		expect(await (await post("application/merge-patch+json", '{"a":3}')).json()).toEqual({ got: { a: 3 } });
	});

	it("still parses form fields", async () => {
		expect(await (await post("application/x-www-form-urlencoded", "a=1&b=two")).json()).toEqual({ got: { a: "1", b: "two" } });
	});

	it("does not parse JSON sent with a type that only mentions application/json", async () => {
		expect(await (await post("text/plain; x=application/json", '{"email":"evil"}')).json()).toEqual({ got: {} });
		expect(await (await post("text/plain", '{"email":"evil"}')).json()).toEqual({ got: {} });
		expect(await (await post("multipart/form-data; boundary=application/json", "x")).json()).toEqual({ got: {} });
	});
});

describe("Node.js adapter", () => {
	async function withNodeServer(app: Web, run: (port: number) => Promise<void>) {
		const { createServer } = await import("node:http");
		const server = createServer((req, res) => app.handleNode(req, res));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			await run((server.address() as { port: number }).port);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	}

	async function raw(port: number, request: string): Promise<string> {
		const net = await import("node:net");
		return new Promise((resolve, reject) => {
			const socket = net.connect(port, "127.0.0.1", () => socket.write(request));
			let data = "";
			socket.on("data", (chunk) => (data += chunk));
			socket.on("end", () => resolve(data));
			socket.on("error", reject);
		});
	}

	it("does not let the Host header change the routed path", async () => {
		const app = new Web();
		app.get("/admin/secret", (ctx) => ctx.text("admin"));
		app.get("/secret", (ctx) => ctx.text(`public ${new URL(ctx.req.url).host}`));

		await withNodeServer(app, async (port) => {
			for (const host of ["evil/admin", "evil?x=", "evil#", "evil@other", "a b"]) {
				const out = await raw(port, `GET /secret HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
				expect(out).not.toContain("admin");
			}
			const normal = await raw(port, `GET /secret HTTP/1.1\r\nHost: example.com:8080\r\nConnection: close\r\n\r\n`);
			expect(normal).toContain("public example.com:8080");
			const docker = await raw(port, `GET /secret HTTP/1.1\r\nHost: my_app:3000\r\nConnection: close\r\n\r\n`);
			expect(docker).toContain("public my_app:3000");
			const absolute = await raw(port, `GET http://example.com/secret HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n`);
			expect(absolute).toContain("public example.com");
		});
	});

	it("sends every Set-Cookie header", async () => {
		const app = new Web();
		app.get("/login", () => {
			const res = new Response("ok");
			res.headers.append("Set-Cookie", "a=1; Path=/");
			res.headers.append("Set-Cookie", "b=2; Path=/; Expires=Thu, 01 Jan 2099 00:00:00 GMT");
			return res;
		});

		await withNodeServer(app, async (port) => {
			const res = await fetch(`http://127.0.0.1:${port}/login`);
			expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/; Expires=Thu, 01 Jan 2099 00:00:00 GMT"]);
		});
	});

	it("streams request bodies and still parses JSON, forms and empty posts", async () => {
		const app = new Web();
		app.post("/echo", async (ctx) => ctx.json({ got: await ctx.body() }));
		app.post("/size", async (ctx) => ctx.text(String((await ctx.req.arrayBuffer()).byteLength)));

		await withNodeServer(app, async (port) => {
			const json = await fetch(`http://127.0.0.1:${port}/echo`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
			expect(await json.json()).toEqual({ got: { a: 1 } });
			const form = await fetch(`http://127.0.0.1:${port}/echo`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: "x=1",
			});
			expect(await form.json()).toEqual({ got: { x: "1" } });
			const empty = await fetch(`http://127.0.0.1:${port}/echo`, { method: "POST", headers: { "content-type": "application/json" } });
			expect(await empty.json()).toEqual({ got: {} });
			const big = new Uint8Array(3 * 1024 * 1024).fill(7);
			const size = await fetch(`http://127.0.0.1:${port}/size`, { method: "POST", body: big });
			expect(await size.text()).toBe(String(big.byteLength));
			const chunked = await raw(
				port,
				`POST /size HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n`,
			);
			expect(chunked).toMatch(/\r\n\r\n(2\r\n)?11(\r\n|$)/);
		});
	});

	it("answers before reading a body the handler does not need", async () => {
		const app = new Web();
		app.post("/upload", (ctx) => ctx.text("refused", 413));

		await withNodeServer(app, async (port) => {
			const net = await import("node:net");
			const reply = await new Promise<string>((resolve, reject) => {
				const socket = net.connect(port, "127.0.0.1", () => {
					socket.write(`POST /upload HTTP/1.1\r\nHost: x\r\nContent-Length: 1073741824\r\nConnection: close\r\n\r\n`);
					socket.write(new Uint8Array(64 * 1024));
				});
				let data = "";
				socket.on("data", (chunk) => {
					data += chunk;
					if (data.includes("refused")) {
						socket.destroy();
						resolve(data);
					}
				});
				socket.on("error", reject);
				setTimeout(() => {
					socket.destroy();
					resolve(data);
				}, 2000);
			});
			expect(reply).toContain("413");
			expect(reply).toContain("refused");
		});
	});
});

describe("Malformed paths", () => {
	it("passes malformed percent-encoding through instead of failing with 500", async () => {
		const app = new Web();
		app.use("/files/:name", async (ctx, next) => next());
		app.get("/users/:id", (ctx) => ctx.text(`id=${ctx.params.id}`));
		app.get("/files/:name", (ctx) => ctx.text(`name=${ctx.params.name}`));

		const bad = await app.handle(new Request("http://localhost/users/%E0%A4"));
		expect(bad.status).toBe(200);
		expect(await bad.text()).toBe("id=%E0%A4");
		const viaMiddleware = await app.handle(new Request("http://localhost/files/%ZZ"));
		expect(viaMiddleware.status).toBe(200);
		expect(await viaMiddleware.text()).toBe("name=%ZZ");
		expect(await (await app.handle(new Request("http://localhost/users/caf%C3%A9"))).text()).toBe("id=café");
	});
});
