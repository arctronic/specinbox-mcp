import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test, vi } from "vitest";
import { SpecinboxClient, SpecinboxError, VERSION, type Message, type MessageSummary } from "./client.js";
import { createInbox, createServer, deleteInbox, getMessage, listMessages, waitForMessage } from "./server.js";

const KEY = "tm_test_" + "a".repeat(43);
const API = "https://api.example.test";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function fetchQueue(...responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch ${init.method} ${url}`);
    return next;
  });
  return { fetch: fn as unknown as typeof fetch, calls, remaining: () => responses.length };
}

function fakeClock() {
  let t = 1_700_000_000_000;
  return { now: () => t, sleep: vi.fn(async (ms: number) => void (t += ms)) };
}

const summary: MessageSummary = {
  id: "msg_1",
  object: "message",
  inbox_id: "inb_1",
  from: "Acme <no-reply@acme.test>",
  to: "k3v9@sandbox.specinbox.com",
  subject: "Your verification code is 731942",
  received_at: "2026-12-07T14:05:03Z",
  size: 812,
  attachment_count: 0,
};

const detail: Message = {
  ...summary,
  date: "Mon, 07 Dec 2026 14:05:02 +0000",
  text: "Your code is 731942\n\nOr click https://acme.test/verify?code=731942.\n",
  html: '<p>Your code is <b>731942</b></p><a href="https://acme.test/verify?code=731942">Verify</a>',
  truncated: false,
  message_id: "<x@acme.test>",
  in_reply_to: null,
  references: [],
  loopback: false,
  attachments: [],
};

const emptyList = () => jsonResponse(200, { object: "list", data: [], has_more: false, next_cursor: null });
const listWith = (...data: MessageSummary[]) => jsonResponse(200, { object: "list", data, has_more: false, next_cursor: null });

describe("create_inbox", () => {
  test("returns id and address, and the fixture note for a test-mode inbox", async () => {
    const q = fetchQueue(
      jsonResponse(201, {
        id: "inb_1",
        object: "inbox",
        address: "k3v9@sandbox.specinbox.com",
        domain: "sandbox.specinbox.com",
        livemode: false,
        status: "active",
        created_at: "2026-12-07T14:05:00Z",
        expires_at: null,
      }),
    );
    const out = await createInbox(new SpecinboxClient(KEY, API, q.fetch), { expires_in: 600 });
    expect(out.id).toBe("inb_1");
    expect(out.address).toBe("k3v9@sandbox.specinbox.com");
    expect(out.note).toContain("424242");
    expect(q.calls[0].init.body).toBe(JSON.stringify({ expires_in: 600 }));
  });

  test("omits the note for a live inbox", async () => {
    const q = fetchQueue(jsonResponse(201, { id: "inb_2", object: "inbox", address: "a@temp-mail.lol", domain: "temp-mail.lol", livemode: true, status: "active", created_at: "x", expires_at: null }));
    const out = await createInbox(new SpecinboxClient(KEY, API, q.fetch), {});
    expect(out).not.toHaveProperty("note");
  });
});

test("list_messages passes limit/since/cursor and returns summaries", async () => {
  const q = fetchQueue(listWith(summary));
  const out = await listMessages(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1", limit: 5, since: "2026-12-07T14:00:00Z" });
  expect(q.calls[0].url).toBe(`${API}/v1/inboxes/inb_1/messages?limit=5&since=2026-12-07T14%3A00%3A00Z`);
  expect(out.messages).toEqual([
    { id: "msg_1", from: summary.from, to: summary.to, subject: summary.subject, received_at: summary.received_at, size: 812, attachment_count: 0 },
  ]);
  expect(out.has_more).toBe(false);
});

describe("get_message", () => {
  test("returns text, html_length, otp codes and links", async () => {
    const q = fetchQueue(jsonResponse(200, detail));
    const out = await getMessage(new SpecinboxClient(KEY, API, q.fetch), { message_id: "msg_1" });
    expect(q.calls[0].url).toBe(`${API}/v1/messages/msg_1`);
    expect(out.text).toBe(detail.text);
    expect(out.html_length).toBe(detail.html.length);
    expect(out.otp_codes).toEqual(["731942"]);
    expect(out.links).toEqual(["https://acme.test/verify?code=731942"]);
    expect(out.text_truncated).toBe(false);
  });

  test("finds the code in the HTML part when the text part is only a stub", async () => {
    const q = fetchQueue(jsonResponse(200, { ...detail, subject: "Sign in to Acme", text: "View this email in your browser", html: "<p>Your one-time code is <b>883201</b></p>" }));
    const out = await getMessage(new SpecinboxClient(KEY, API, q.fetch), { message_id: "msg_1" });
    expect(out.text).toBe("View this email in your browser");
    expect(out.otp_codes).toEqual(["883201"]);
  });

  test("falls back to stripped HTML when there is no text part, and truncates long bodies", async () => {
    const long = "x".repeat(25_000);
    const q = fetchQueue(jsonResponse(200, { ...detail, subject: "Hello", text: "", html: `<p>Code <b>5566</b></p><p>${long}</p>` }));
    const out = await getMessage(new SpecinboxClient(KEY, API, q.fetch), { message_id: "msg_1" });
    expect(out.otp_codes).toEqual(["5566"]);
    expect(out.text.startsWith("Code 5566")).toBe(true);
    expect(out.text.length).toBe(20_000);
    expect(out.text_truncated).toBe(true);
  });
});

describe("wait_for_message", () => {
  test("polls until a message matching the filters arrives and returns it enriched", async () => {
    const other: MessageSummary = { ...summary, id: "msg_0", subject: "Welcome to Acme", from: "Acme <hello@acme.test>" };
    const q = fetchQueue(emptyList(), listWith(other), listWith(summary, other), jsonResponse(200, detail));
    const clock = fakeClock();
    const out = await waitForMessage(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1", subject_contains: "verification code", timeout_seconds: 30 }, clock);
    expect(out.found).toBe(true);
    if (!out.found) throw new Error("unreachable");
    expect(out.message.id).toBe("msg_1");
    expect(out.message.otp_codes).toEqual(["731942"]);
    expect(out.waited_seconds).toBe(4);
    expect(clock.sleep).toHaveBeenCalledTimes(2);
    expect(clock.sleep).toHaveBeenNthCalledWith(1, 2000);
    expect(q.calls[3].url).toBe(`${API}/v1/messages/msg_1`);
  });

  test("filters on from_contains case-insensitively", async () => {
    const q = fetchQueue(listWith({ ...summary, id: "msg_9", from: "Other <x@other.test>" }), listWith(summary), jsonResponse(200, detail));
    const out = await waitForMessage(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1", from_contains: "ACME.TEST" }, fakeClock());
    expect(out.found).toBe(true);
    expect(q.calls).toHaveLength(3);
  });

  test("honours Retry-After on a 429 instead of hammering", async () => {
    const q = fetchQueue(
      jsonResponse(429, { error: { type: "rate_limited", message: "10 requests per second per key", request_id: "req_1" } }, { "Retry-After": "3" }),
      listWith(summary),
      jsonResponse(200, detail),
    );
    const clock = fakeClock();
    const out = await waitForMessage(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1" }, clock);
    expect(out.found).toBe(true);
    expect(clock.sleep).toHaveBeenCalledTimes(1);
    expect(clock.sleep).toHaveBeenCalledWith(3000);
  });

  test("surfaces a 429 quota_exceeded at once instead of sleeping out the timeout", async () => {
    const q = fetchQueue(
      jsonResponse(429, { error: { type: "quota_exceeded", message: "Daily request quota reached.", request_id: "req_q" } }, { "Retry-After": "35400" }),
    );
    const clock = fakeClock();
    await expect(waitForMessage(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1" }, clock)).rejects.toBeInstanceOf(SpecinboxError);
    expect(q.calls).toHaveLength(1);
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  test("surfaces a rate_limited 429 whose Retry-After is past the deadline", async () => {
    const q = fetchQueue(jsonResponse(429, { error: { type: "rate_limited", message: "slow down", request_id: "req_r" } }, { "Retry-After": "30" }));
    const clock = fakeClock();
    await expect(waitForMessage(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1", timeout_seconds: 10 }, clock)).rejects.toBeInstanceOf(SpecinboxError);
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  test("a 429 without a numeric Retry-After falls back to the poll interval", async () => {
    const q = fetchQueue(new Response("rate limited", { status: 429 }), listWith(summary), jsonResponse(200, detail));
    const clock = fakeClock();
    const out = await waitForMessage(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1" }, clock);
    expect(out.found).toBe(true);
    expect(clock.sleep).toHaveBeenCalledWith(2000);
  });

  test("keeps polling through transient 5xx but gives up after three in a row", async () => {
    const err503 = () => jsonResponse(503, { error: { type: "unavailable", message: "try later", request_id: "req_5" } });
    const ok = fetchQueue(err503(), err503(), listWith(summary), jsonResponse(200, detail));
    const out = await waitForMessage(new SpecinboxClient(KEY, API, ok.fetch), { inbox_id: "inb_1" }, fakeClock());
    expect(out.found).toBe(true);
    expect(ok.calls).toHaveLength(4);

    const down = fetchQueue(err503(), err503(), err503(), listWith(summary));
    await expect(waitForMessage(new SpecinboxClient(KEY, API, down.fetch), { inbox_id: "inb_1" }, fakeClock())).rejects.toBeInstanceOf(SpecinboxError);
    expect(down.calls).toHaveLength(3);
  });

  test("returns found: false (not an exception) after the timeout", async () => {
    const q = fetchQueue(emptyList(), emptyList(), emptyList(), emptyList(), emptyList(), emptyList());
    const clock = fakeClock();
    const out = await waitForMessage(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1", timeout_seconds: 5, since: "2026-12-07T14:00:00Z" }, clock);
    expect(out.found).toBe(false);
    if (out.found) throw new Error("unreachable");
    expect(out.message).toContain("No message yet in inbox inb_1 after 5 seconds");
    expect(out.message).toContain("received since 2026-12-07T14:00:00Z");
    expect(out.polls).toBe(3);
    expect(q.calls[0].url).toContain("since=2026-12-07T14%3A00%3A00Z");
    expect(q.remaining()).toBe(3);
  });

  test("clamps timeout_seconds to 300 and never sleeps past the deadline", async () => {
    const q = fetchQueue(...Array.from({ length: 200 }, emptyList));
    const clock = fakeClock();
    const start = clock.now();
    const out = await waitForMessage(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1", timeout_seconds: 9999 }, clock);
    expect(out.found).toBe(false);
    expect(clock.now() - start).toBe(300_000);
  });

  test("propagates non-429 API errors", async () => {
    const q = fetchQueue(jsonResponse(404, { error: { type: "not_found", message: "No such inbox.", request_id: "req_2" } }));
    await expect(waitForMessage(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_x" }, fakeClock())).rejects.toBeInstanceOf(SpecinboxError);
  });
});

test("delete_inbox returns a confirmation on 204", async () => {
  const q = fetchQueue(new Response(null, { status: 204 }));
  const out = await deleteInbox(new SpecinboxClient(KEY, API, q.fetch), { inbox_id: "inb_1" });
  expect(out).toEqual({ deleted: true, inbox_id: "inb_1" });
  expect(q.calls[0].init.method).toBe("DELETE");
  expect(q.calls[0].url).toBe(`${API}/v1/inboxes/inb_1`);
});

describe("MCP wiring", () => {
  async function connect(fetchImpl: typeof fetch) {
    const server = createServer({ apiKey: KEY, apiUrl: API, fetch: fetchImpl }, fakeClock());
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientT);
    return client;
  }

  test("exposes the five tools with descriptions and schemas", async () => {
    const client = await connect(fetchQueue().fetch);
    expect(client.getServerVersion()?.version).toBe(VERSION);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["create_inbox", "delete_inbox", "get_message", "list_messages", "wait_for_message"]);
    for (const t of tools) expect(t.description?.length ?? 0).toBeGreaterThan(80);
    const wait = tools.find((t) => t.name === "wait_for_message")!;
    expect(Object.keys(wait.inputSchema.properties ?? {}).sort()).toEqual(["from_contains", "inbox_id", "since", "subject_contains", "timeout_seconds"]);
  });

  test("a tool call returns JSON text, and an API error returns isError with a readable message", async () => {
    const q = fetchQueue(
      jsonResponse(201, { id: "inb_1", object: "inbox", address: "a@sandbox.specinbox.com", domain: "sandbox.specinbox.com", livemode: false, status: "active", created_at: "x", expires_at: null }),
      jsonResponse(401, { error: { type: "unauthenticated", message: "Invalid API key.", request_id: "req_3" } }),
    );
    const client = await connect(q.fetch);

    const ok = await client.callTool({ name: "create_inbox", arguments: {} });
    const text = (ok.content as { type: string; text: string }[])[0].text;
    expect(JSON.parse(text).address).toBe("a@sandbox.specinbox.com");
    expect(ok.isError).toBeFalsy();

    const bad = await client.callTool({ name: "list_messages", arguments: { inbox_id: "inb_1" } });
    expect(bad.isError).toBe(true);
    const msg = (bad.content as { type: string; text: string }[])[0].text;
    expect(msg).toContain("unauthenticated (HTTP 401)");
    expect(msg).toContain("SPECINBOX_API_KEY");
    expect(msg).not.toContain(KEY);
  });

  test("rejects an argument that fails the schema before any HTTP call", async () => {
    const q = fetchQueue();
    const client = await connect(q.fetch);
    const res = await client.callTool({ name: "get_message", arguments: { message_id: "inb_wrong" } });
    expect(res.isError).toBe(true);
    expect(q.calls).toHaveLength(0);
  });
});
