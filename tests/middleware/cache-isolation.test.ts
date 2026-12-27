import { describe, expect, it } from "bun:test";
import { Web } from "../../packages/core/src";
import { cache, LRUCache, MemoryCache, type CacheEntry } from "../../packages/middleware/src/cache";

const entry = (body: string): CacheEntry => ({ status: 200, headers: {}, body, timestamp: Date.now() });

describe("cache isolation", () => {
	it("does not share responses between users by Authorization or Cookie", async () => {
		const app = new Web();
		app.use(cache());
		app.get("/me", (ctx) => ctx.text(ctx.req.headers.get("authorization") ?? ctx.req.headers.get("cookie") ?? "anonymous"));

		await (await app.handle(new Request("http://localhost/me", { headers: { authorization: "Bearer alice" } }))).text();
		await Bun.sleep(10);
		const bob = await app.handle(new Request("http://localhost/me", { headers: { authorization: "Bearer bob" } }));
		expect(await bob.text()).toBe("Bearer bob");

		await (await app.handle(new Request("http://localhost/me", { headers: { cookie: "session=alice" } }))).text();
		await Bun.sleep(10);
		const carol = await app.handle(new Request("http://localhost/me", { headers: { cookie: "session=carol" } }));
		expect(await carol.text()).toBe("session=carol");

		await (await app.handle(new Request("http://localhost/me"))).text();
		await Bun.sleep(10);
		const anon = await app.handle(new Request("http://localhost/me"));
		expect(anon.headers.get("x-cache-status")).toBe("HIT");
	});

	it("keeps caching per user when the header is part of the key", async () => {
		let calls = 0;
		const app = new Web();
		app.use(cache({ varyHeaders: ["Cookie"] }));
		app.get("/me", (ctx) => ctx.text(`${ctx.req.headers.get("cookie")} ${++calls}`));

		const get = async (cookie: string) => (await app.handle(new Request("http://localhost/me", { headers: { cookie } }))).text();
		expect(await get("s=a")).toBe("s=a 1");
		await Bun.sleep(10);
		expect(await get("s=a")).toBe("s=a 1");
		expect(await get("s=b")).toBe("s=b 2");
	});

	it("shares responses for authenticated requests only when asked", async () => {
		let calls = 0;
		const app = new Web();
		app.use(cache({ cacheAuthenticated: true }));
		app.get("/public", (ctx) => ctx.text(String(++calls)));

		await (await app.handle(new Request("http://localhost/public", { headers: { cookie: "theme=dark" } }))).text();
		await Bun.sleep(10);
		const res = await app.handle(new Request("http://localhost/public", { headers: { cookie: "theme=light" } }));
		expect(await res.text()).toBe("1");
	});

	it("refreshes stale entries by running the route, not by fetching the request URL", async () => {
		let calls = 0;
		const originalFetch = globalThis.fetch;
		const fetched: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			fetched.push(String(input instanceof Request ? input.url : input));
			return new Response("INTERNAL");
		}) as typeof fetch;

		try {
			const app = new Web();
			app.use(cache({ ttl: 1, staleWhileRevalidate: true, generateETags: false }));
			app.get("/data", (ctx) => ctx.text(`version ${++calls}`));
			const url = "http://169.254.169.254/data";

			expect(await (await app.handle(new Request(url))).text()).toBe("version 1");
			await Bun.sleep(1100);
			const stale = await app.handle(new Request(url));
			expect(stale.headers.get("x-cache-status")).toBe("STALE");
			expect(await stale.text()).toBe("version 1");
			await Bun.sleep(50);
			const fresh = await app.handle(new Request(url));
			expect(fresh.headers.get("x-cache-status")).toBe("HIT");
			expect(await fresh.text()).toBe("version 2");
			expect(fetched).toEqual([]);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("does not answer 304 from an expired entry", async () => {
		const storage = new MemoryCache();
		const app = new Web();
		app.use(cache({ storage, ttl: 1 }));
		app.get("/doc", (ctx) => ctx.text("body"));

		const first = await app.handle(new Request("http://localhost/doc"));
		const etag = first.headers.get("etag")!;
		await Bun.sleep(10);
		expect((await app.handle(new Request("http://localhost/doc", { headers: { "if-none-match": etag } }))).status).toBe(304);

		const key = "GET:http://localhost/doc";
		const stored = (await storage.get(key))!;
		await storage.set(key, { ...stored, timestamp: Date.now() - 5000 }, 60);
		const expired = await app.handle(new Request("http://localhost/doc", { headers: { "if-none-match": etag } }));
		expect(expired.status).toBe(200);
	});

	it("limits the number of entries in MemoryCache", async () => {
		const storage = new MemoryCache(3);
		for (const key of ["a", "b", "c", "d"]) await storage.set(key, entry(key), 60);
		expect(await storage.get("a")).toBeNull();
		expect((await storage.get("d"))?.body).toBe("d");
		await storage.set("b", entry("b2"), 60);
		await storage.set("e", entry("e"), 60);
		expect(await storage.get("c")).toBeNull();
		expect((await storage.get("b"))?.body).toBe("b2");
		await storage.clear();
	});

	it("keeps stale entries in LRUCache for maxStaleAge", async () => {
		const storage = new LRUCache(10);
		await storage.set("k", entry("v"), 1, 60);
		const raw = (storage as unknown as { cache: Map<string, { expiry?: number }> }).cache.get("k")!;
		expect(raw.expiry! - Date.now()).toBeGreaterThan(59_000);
	});
});
