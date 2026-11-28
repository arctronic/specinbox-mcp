// The MCP server: five tools over SpecinboxClient. Tool logic lives in plain
// async functions (createInbox, listMessages, ...) so tests call them with a
// mocked fetch and a fake clock; createServer only wires them to the SDK.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SpecinboxClient, SpecinboxError, VERSION, describeError, type Message } from "./client.js";
import { extractLinks, extractOtpCodes, stripHtml } from "./extract.js";

export interface Deps {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const realDeps: Deps = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

const POLL_MS = 2000;
const MAX_TEXT_CHARS = 20_000;
const TEST_FIXTURE_NOTE =
  "Test-mode inbox: it already holds one fixture message from Specinbox Fixtures with the code 424242. Nothing outside can email it; use it to exercise the flow deterministically.";

// --- tool logic ------------------------------------------------------------

export async function createInbox(client: SpecinboxClient, args: { domain?: string; local_part?: string; expires_in?: number }) {
  const inbox = await client.createInbox(args);
  return {
    id: inbox.id,
    address: inbox.address,
    domain: inbox.domain,
    livemode: inbox.livemode,
    status: inbox.status,
    created_at: inbox.created_at,
    expires_at: inbox.expires_at,
    ...(inbox.livemode ? {} : { note: TEST_FIXTURE_NOTE }),
  };
}

export async function listMessages(client: SpecinboxClient, args: { inbox_id: string; limit?: number; since?: string; cursor?: string }) {
  const list = await client.listMessages(args.inbox_id, { limit: args.limit, since: args.since, cursor: args.cursor });
  return {
    inbox_id: args.inbox_id,
    messages: list.data.map((m) => ({
      id: m.id,
      from: m.from,
      to: m.to,
      subject: m.subject,
      received_at: m.received_at,
      size: m.size,
      attachment_count: m.attachment_count,
    })),
    has_more: list.has_more,
    next_cursor: list.next_cursor,
  };
}

export function enrichMessage(m: Message) {
  const bodyText = m.text || stripHtml(m.html);
  const text = bodyText.length > MAX_TEXT_CHARS ? bodyText.slice(0, MAX_TEXT_CHARS) : bodyText;
  return {
    id: m.id,
    inbox_id: m.inbox_id,
    from: m.from,
    to: m.to,
    subject: m.subject,
    received_at: m.received_at,
    date: m.date,
    text,
    text_truncated: text.length < bodyText.length,
    html_length: m.html.length,
    // The text part may be a stub ("View this email in your browser") while the
    // code lives only in the HTML, so scan both; dedupe handles the overlap.
    otp_codes: extractOtpCodes(m.subject, bodyText, m.text ? stripHtml(m.html) : ""),
    links: extractLinks(bodyText, m.html),
    attachments: m.attachments,
    truncated: m.truncated,
    loopback: m.loopback,
  };
}

export async function getMessage(client: SpecinboxClient, args: { message_id: string }) {
  return enrichMessage(await client.getMessage(args.message_id));
}

export async function waitForMessage(
  client: SpecinboxClient,
  args: { inbox_id: string; subject_contains?: string; from_contains?: string; since?: string; timeout_seconds?: number },
  deps: Deps = realDeps,
) {
  const timeoutMs = Math.min(Math.max(args.timeout_seconds ?? 60, 1), 300) * 1000;
  const start = deps.now();
  const deadline = start + timeoutMs;
  const subj = args.subject_contains?.toLowerCase();
  const from = args.from_contains?.toLowerCase();
  let polls = 0;
  let serverErrors = 0;

  for (;;) {
    let waitMs = POLL_MS;
    try {
      polls += 1;
      const list = await client.listMessages(args.inbox_id, { limit: 50, since: args.since });
      serverErrors = 0;
      const hit = list.data.find(
        (m) => (!subj || m.subject.toLowerCase().includes(subj)) && (!from || m.from.toLowerCase().includes(from)),
      );
      if (hit) {
        return {
          found: true as const,
          waited_seconds: Math.round((deps.now() - start) / 1000),
          message: enrichMessage(await client.getMessage(hit.id)),
        };
      }
    } catch (err) {
      if (!(err instanceof SpecinboxError)) throw err;
      if (err.status === 429 && err.type !== "quota_exceeded") {
        // Politeness: a 429 says when to come back; honour it instead of hammering.
        // No numeric Retry-After (a CDN or proxy 429) means plain polling cadence.
        // quota_exceeded falls through: its Retry-After is hours or days away, and
        // the agent needs to see the quota hint, not a found: false after the timeout.
        waitMs = err.retryAfter === undefined ? POLL_MS : Math.max(err.retryAfter * 1000, POLL_MS);
        if (waitMs > deadline - deps.now()) throw err;
      } else if (err.status >= 500 && ++serverErrors < 3) {
        // Transient 502/503: keep polling; three in a row is an outage, surface it.
      } else {
        throw err;
      }
    }
    const remaining = deadline - deps.now();
    if (remaining <= 0) break;
    await deps.sleep(Math.min(waitMs, remaining));
    if (deps.now() >= deadline) break;
  }

  const filters = [subj && `subject contains "${args.subject_contains}"`, from && `from contains "${args.from_contains}"`, args.since && `received since ${args.since}`]
    .filter(Boolean)
    .join(", ");
  return {
    found: false as const,
    waited_seconds: Math.round(timeoutMs / 1000),
    polls,
    message: `No message yet in inbox ${args.inbox_id} after ${Math.round(timeoutMs / 1000)} seconds${filters ? ` (${filters})` : ""}. The inbox is still active: confirm the email was sent to its address, then call wait_for_message again or list_messages to see what has arrived.`,
  };
}

export async function deleteInbox(client: SpecinboxClient, args: { inbox_id: string }) {
  await client.deleteInbox(args.inbox_id);
  return { deleted: true, inbox_id: args.inbox_id };
}

// --- MCP wiring ----------------------------------------------------------------

function textResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return textResult(await fn());
  } catch (err) {
    const text = err instanceof SpecinboxError ? describeError(err) : `specinbox-mcp: ${err instanceof Error ? err.message : String(err)}`;
    return { content: [{ type: "text", text }], isError: true };
  }
}

const inboxId = z.string().regex(/^inb_/, "an inbox id starts with inb_").describe("Inbox id from create_inbox, e.g. inb_3k9fQ2mZp7Lx4Rt8vB1nWc.");
const since = z
  .string()
  .optional()
  .describe("ISO 8601 timestamp; only messages received at or after it. Pass the time you triggered the signup to ignore older mail (in test mode, the seeded fixture).");

export function createServer(opts: { apiKey: string; apiUrl: string; fetch?: typeof fetch }, deps: Deps = realDeps): McpServer {
  const client = new SpecinboxClient(opts.apiKey, opts.apiUrl, opts.fetch);
  const server = new McpServer({ name: "specinbox", version: VERSION });

  server.registerTool(
    "create_inbox",
    {
      title: "Create inbox",
      description:
        "Create a fresh, real email inbox and get its address. Use it before any flow that sends an email: signing up on a site, requesting an OTP, a magic link or a password reset. Returns the inbox id (inb_...) you pass to the other tools and the address to type into the form. By default the inbox never expires and sits on the default public Specinbox domain, in.specinbox.com (another public domain only while that one is offline), unless you pass domain; set expires_in to have it clean itself up. domain and local_part only work on your organization's own verified custom domain. With a tm_test_ key the inbox is a sandbox inbox pre-seeded with one fixture message whose code is 424242.",
      inputSchema: {
        expires_in: z.number().int().min(60).max(2_592_000).optional().describe("Seconds until the inbox expires on its own (60 to 2592000). Omit for no expiry."),
        domain: z.string().optional().describe("A domain from your account's domain list. Omit for the default public domain, in.specinbox.com. Ignored by test keys."),
        local_part: z.string().regex(/^[a-z0-9][a-z0-9._+-]{0,63}$/).optional().describe("The part before @, only on your own verified custom domain."),
      },
    },
    (args) => run(() => createInbox(client, args)),
  );

  server.registerTool(
    "list_messages",
    {
      title: "List messages",
      description:
        "List the messages an inbox has received, newest first, as summaries (id, from, to, subject, received_at, size, attachment_count). Use it to see what has arrived; then call get_message with a message id for the body, codes and links. To block until a specific email shows up, use wait_for_message instead. Paginate with next_cursor when has_more is true.",
      inputSchema: {
        inbox_id: inboxId,
        limit: z.number().int().min(1).max(100).optional().describe("Page size, 1 to 100 (default 20)."),
        since,
        cursor: z.string().optional().describe("next_cursor from the previous page."),
      },
    },
    (args) => run(() => listMessages(client, args)),
  );

  server.registerTool(
    "get_message",
    {
      title: "Get message",
      description:
        "Read one message in full: plain text body (HTML converted to text when there is no text part), html_length, attachment metadata, plus convenience fields otp_codes (every 4 to 8 digit code found in subject and body, subject first) and links (every http(s) URL in the body and HTML). Use after list_messages or when you already have a message id (msg_...). Text longer than 20,000 characters is cut and flagged with text_truncated.",
      inputSchema: {
        message_id: z.string().regex(/^msg_/, "a message id starts with msg_").describe("Message id from list_messages or wait_for_message, e.g. msg_8Yt2Lq9vB4nX1kZp7Rm3Wd."),
      },
    },
    (args) => run(() => getMessage(client, args)),
  );

  server.registerTool(
    "wait_for_message",
    {
      title: "Wait for message",
      description:
        "Block until an email arrives in the inbox, then return it in full with otp_codes and links already extracted. Use this right after triggering a signup, OTP, magic-link or password-reset email instead of polling list_messages yourself. Optional filters narrow the match by subject or sender substring (case-insensitive); since ignores mail received before that instant. Polls Specinbox every 2 seconds and backs off when rate limited. On timeout it returns found: false with a plain explanation, never an error, so you can retry or inspect the inbox with list_messages.",
      inputSchema: {
        inbox_id: inboxId,
        subject_contains: z.string().optional().describe("Only match messages whose subject contains this text (case-insensitive)."),
        from_contains: z.string().optional().describe("Only match messages whose From header contains this text (case-insensitive), e.g. a sender domain."),
        since,
        timeout_seconds: z.number().int().min(1).max(300).optional().describe("How long to wait, 1 to 300 seconds (default 60)."),
      },
    },
    (args) => run(() => waitForMessage(client, args, deps)),
  );

  server.registerTool(
    "delete_inbox",
    {
      title: "Delete inbox",
      description:
        "Delete an inbox and every message in it, freeing one of the plan's active-inbox slots. Use it when a test flow is finished, or when create_inbox fails with limit_reached. Returns {deleted: true, inbox_id}. Irreversible; the id stops working immediately.",
      inputSchema: { inbox_id: inboxId },
    },
    (args) => run(() => deleteInbox(client, args)),
  );

  return server;
}
