import { describe, expect, it } from "bun:test";
import { Web } from "../../packages/core/src";
import { csrf } from "../../packages/middleware/src/csrf";

function appWith(options?: Parameters<typeof csrf>[0]) {
	const app = new Web();
	app.use(csrf(options));
	app.get("/data", (ctx) => ctx.text("read"));
	app.post("/data", (ctx) => ctx.text("written"));
	app.delete("/data", (ctx) => ctx.text("deleted"));
	return app;
}

const send = (app: Web, method: string, headers: Record<string, string> = {}, url = "https://app.example.com/data") =>
	app.handle(new Request(url, { method, headers }));

describe("csrf", () => {
	it("allows safe methods from anywhere", async () => {
		const res = await send(appWith(), "GET", { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
		expect(res.status).toBe(200);
	});

	it("allows same-origin and user-initiated requests by Sec-Fetch-Site", async () => {
		const app = appWith();
		expect((await send(app, "POST", { "sec-fetch-site": "same-origin", origin: "https://app.example.com" })).status).toBe(200);
		expect((await send(app, "POST", { "sec-fetch-site": "none" })).status).toBe(200);
	});

	it("refuses cross-site requests", async () => {
		const app = appWith();
		const res = await send(app, "POST", { "sec-fetch-site": "cross-site", origin: "https://evil.example" });
		expect(res.status).toBe(403);
		expect(await res.text()).toBe("Cross-site request refused");
		expect((await send(app, "DELETE", { "sec-fetch-site": "cross-site", origin: "https://evil.example" })).status).toBe(403);
	});

	it("refuses same-site requests from another origin unless listed", async () => {
		const headers = { "sec-fetch-site": "same-site", origin: "https://blog.example.com" };
		expect((await send(appWith(), "POST", headers)).status).toBe(403);
		expect((await send(appWith({ origin: ["https://blog.example.com"] }), "POST", headers)).status).toBe(200);
		expect((await send(appWith({ origin: (o) => o.endsWith(".example.com") }), "POST", headers)).status).toBe(200);
	});

	it("falls back to Origin when Sec-Fetch-Site is missing", async () => {
		const app = appWith();
		expect((await send(app, "POST", { origin: "https://app.example.com" })).status).toBe(200);
		expect((await send(app, "POST", { origin: "https://evil.example" })).status).toBe(403);
		expect((await send(app, "POST", { origin: "null" })).status).toBe(403);
	});

	it("allows the public origin behind a proxy that rewrites Host", async () => {
		const app = appWith({ origin: "https://app.example.com/" });
		expect((await send(app, "POST", { origin: "https://app.example.com" }, "http://127.0.0.1:3000/data")).status).toBe(200);
	});

	it("allows clients that send neither header", async () => {
		expect((await send(appWith(), "POST")).status).toBe(200);
	});

	it("refuses a cross-site request that hides its Origin", async () => {
		expect((await send(appWith(), "POST", { "sec-fetch-site": "cross-site" })).status).toBe(403);
	});

	it("supports skip, message and status options", async () => {
		const headers = { "sec-fetch-site": "cross-site", origin: "https://evil.example" };
		expect((await send(appWith({ skip: (ctx) => ctx.req.headers.get("x-webhook") === "1" }), "POST", { ...headers, "x-webhook": "1" })).status).toBe(200);
		const res = await send(appWith({ message: "nope", statusCode: 400 }), "POST", headers);
		expect(res.status).toBe(400);
		expect(await res.text()).toBe("nope");
	});
});
