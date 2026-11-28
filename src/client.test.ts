import { describe, expect, test, vi } from "vitest";
import { DEFAULT_API_URL, SpecinboxClient, SpecinboxError, describeError } from "./client.js";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function fetchQueue(...responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error("fetch called more times than expected");
    return next;
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const KEY = "tm_test_" + "a".repeat(43);

describe("SpecinboxClient.request", () => {
  test("defaults to the production API host", () => {
    expect(DEFAULT_API_URL).toBe("https://api.specinbox.com");
  });

  test("sends the bearer key, JSON body and query params to the /v1 base", async () => {
    const q = fetchQueue(jsonResponse(201, { id: "inb_1" }), jsonResponse(200, { object: "list", data: [], has_more: false, next_cursor: null }));
    const client = new SpecinboxClient(KEY, "https://api.example.test/", q.fetch);

    await client.createInbox({ expires_in: 600 });
    expect(q.calls[0].url).toBe("https://api.example.test/v1/inboxes");
    expect(q.calls[0].init.method).toBe("POST");
    const headers = q.calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["User-Agent"]).toMatch(/^specinbox-mcp\/\d/);
    expect(q.calls[0].init.body).toBe(JSON.stringify({ expires_in: 600 }));

    await client.listMessages("inb_1", { limit: 5, since: "2026-12-07T14:05:00Z", cursor: undefined });
    expect(q.calls[1].url).toBe("https://api.example.test/v1/inboxes/inb_1/messages?limit=5&since=2026-12-07T14%3A05%3A00Z");
    expect(q.calls[1].init.body).toBeUndefined();
  });

  test("treats 204 as success with no body", async () => {
    const q = fetchQueue(new Response(null, { status: 204 }));
    const client = new SpecinboxClient(KEY, "https://api.example.test", q.fetch);
    await expect(client.deleteInbox("inb_1")).resolves.toBeUndefined();
    expect(q.calls[0].init.method).toBe("DELETE");
  });

  test("maps the error envelope and Retry-After into SpecinboxError", async () => {
    const q = fetchQueue(
      jsonResponse(429, { error: { type: "quota_exceeded", message: "20 inbox creations per day on this plan; resets 2026-12-08T00:00:00Z.", request_id: "req_1" } }, { "Retry-After": "35400" }),
    );
    const client = new SpecinboxClient(KEY, "https://api.example.test", q.fetch);
    const err = await client.createInbox({}).catch((e) => e);
    expect(err).toBeInstanceOf(SpecinboxError);
    expect(err.status).toBe(429);
    expect(err.type).toBe("quota_exceeded");
    expect(err.retryAfter).toBe(35400);
    expect(err.requestId).toBe("req_1");
    expect(describeError(err)).toContain("quota_exceeded (HTTP 429)");
    expect(describeError(err)).toContain("Retry after 35400 seconds");
  });

  test("falls back to a generic type when the body is not the envelope", async () => {
    const q = fetchQueue(new Response("Bad gateway", { status: 502 }));
    const client = new SpecinboxClient(KEY, "https://api.example.test", q.fetch);
    const err = await client.getMessage("msg_1").catch((e) => e);
    expect(err.type).toBe("server_error");
    expect(err.message).toContain("HTTP 502");
  });
});

describe("describeError", () => {
  test("adds an agent-readable hint per error type", () => {
    expect(describeError(new SpecinboxError(401, "unauthenticated", "Invalid API key."))).toContain("SPECINBOX_API_KEY");
    expect(describeError(new SpecinboxError(429, "rate_limited", "10 requests per second per key", 2))).toContain("Retry after 2 seconds");
    expect(describeError(new SpecinboxError(403, "limit_reached", "The active inbox limit for this plan has been reached."))).toContain("delete_inbox");
    expect(describeError(new SpecinboxError(418, "teapot", "short and stout"))).toBe("Specinbox error teapot (HTTP 418): short and stout");
  });
});
