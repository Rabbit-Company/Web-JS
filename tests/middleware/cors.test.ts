import { describe, it, expect, beforeEach } from "bun:test";
import { Web } from "../../packages/core/src";
import { cors } from "../../packages/middleware/src/cors";

describe("CORS Middleware", () => {
	let app: Web;

	beforeEach(() => {
		app = new Web();
	});

	it("should allow every origin on requests without an Origin header too, so caches can store the response", async () => {
		app.use(cors({ exposeHeaders: ["X-Total"] }));
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/");
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(res.headers.get("Access-Control-Expose-Headers")).toBe("X-Total");
		expect(res.headers.get("Vary")).toBeNull();
	});

	it("should NOT allow an origin, but vary by it, when a list of origins gets no Origin header", async () => {
		app.use(cors({ origin: ["https://example.com"], credentials: true }));
		app.get("/", (ctx) => ctx.text("OK"));

		const res = await app.handle(new Request("http://localhost/"));
		expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(res.headers.get("Vary")).toBe("Origin");

		const refused = await app.handle(new Request("http://localhost/", { headers: { Origin: "https://evil.example" } }));
		expect(refused.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(refused.headers.get("Vary")).toBe("Origin");
	});

	it("should set wildcard origin when Origin is present and credentials are disabled", async () => {
		app.use(cors());
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			headers: { Origin: "https://example.com" },
		});
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(res.headers.get("Vary")).toBeNull();
	});

	it("should reflect origin and set Vary when credentials are enabled", async () => {
		app.use(cors({ credentials: true }));
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			headers: { Origin: "https://example.com" },
		});
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://example.com");
		expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
		expect(res.headers.get("Vary")).toBe("Origin");
	});

	it("should set specific origin when provided", async () => {
		app.use(cors({ origin: "https://example.com" }));
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			headers: { Origin: "https://example.com" },
		});
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://example.com");
		expect(res.headers.get("Vary")).toBe("Origin");
	});

	it("should not set origin header for disallowed origin", async () => {
		app.use(cors({ origin: "https://example.com" }));
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			headers: { Origin: "https://evil.com" },
		});
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it("should handle array of allowed origins", async () => {
		app.use(
			cors({
				origin: ["https://example.com", "https://app.example.com"],
			}),
		);
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			headers: { Origin: "https://app.example.com" },
		});
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example.com");
		expect(res.headers.get("Vary")).toBe("Origin");
	});

	it("should handle function-based origin validation", async () => {
		app.use(
			cors({
				origin: (origin) => origin.endsWith(".example.com"),
			}),
		);
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			headers: { Origin: "https://sub.example.com" },
		});
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://sub.example.com");
		expect(res.headers.get("Vary")).toBe("Origin");
	});

	it("should handle async function-based origin validation", async () => {
		app.use(
			cors({
				origin: async (origin) => {
					await new Promise((r) => setTimeout(r, 10));
					return origin === "https://allowed.com";
				},
			}),
		);
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			headers: { Origin: "https://allowed.com" },
		});
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://allowed.com");
		expect(res.headers.get("Vary")).toBe("Origin");
	});

	it("should set exposed headers", async () => {
		app.use(
			cors({
				exposeHeaders: ["X-Custom-Header", "X-Another-Header"],
			}),
		);
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			headers: { Origin: "https://example.com" },
		});
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Expose-Headers")).toBe("X-Custom-Header, X-Another-Header");
	});

	it("should set Vary: Origin for preflight when origin is reflected", async () => {
		app.use(
			cors({
				origin: "https://example.com",
			}),
		);
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			method: "OPTIONS",
			headers: { Origin: "https://example.com" },
		});
		const res = await app.handle(req);

		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://example.com");
		expect(res.headers.get("Vary")).toBe("Origin");
	});

	it("should handle preflight OPTIONS request without Vary when using wildcard origin", async () => {
		app.use(
			cors({
				allowMethods: ["GET", "POST", "PUT"],
				allowHeaders: ["Content-Type", "Authorization"],
				maxAge: 3600,
			}),
		);
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			method: "OPTIONS",
			headers: { Origin: "https://example.com" },
		});
		const res = await app.handle(req);

		expect(res.status).toBe(204);
		expect(res.headers.get("Access-Control-Allow-Methods")).toBe("GET, POST, PUT");
		expect(res.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type, Authorization");
		expect(res.headers.get("Access-Control-Max-Age")).toBe("3600");
		expect(res.headers.get("Vary")).toBeNull();
	});

	it("should continue to next middleware when preflightContinue is true", async () => {
		let optionsHandlerCalled = false;

		app.use(cors({ preflightContinue: true }));
		app.options("/", (ctx) => {
			optionsHandlerCalled = true;
			return ctx.text("Custom OPTIONS handler");
		});

		const req = new Request("http://localhost/", {
			method: "OPTIONS",
			headers: { Origin: "https://example.com" },
		});
		const res = await app.handle(req);

		expect(optionsHandlerCalled).toBe(true);
		expect(await res.text()).toBe("Custom OPTIONS handler");
	});

	it("should use custom success status for OPTIONS", async () => {
		app.use(cors({ optionsSuccessStatus: 200 }));
		app.get("/", (ctx) => ctx.text("OK"));

		const req = new Request("http://localhost/", {
			method: "OPTIONS",
			headers: { Origin: "https://example.com" },
		});
		const res = await app.handle(req);

		expect(res.status).toBe(200);
	});
});
