// Thin fetch wrapper over the Specinbox /v1 API. Shapes mirror the public
// OpenAPI document (https://devapi.temp-mail.lol/v1/openapi.json); nothing
// here is invented.
import { createRequire } from "node:module";

export const DEFAULT_API_URL = "https://devapi.temp-mail.lol";

const VERSION: string = createRequire(import.meta.url)("../package.json").version;

export interface Inbox {
  id: string;
  object: "inbox";
  address: string;
  domain: string;
  livemode: boolean;
  status: "active" | "expired";
  created_at: string;
  expires_at: string | null;
}

export interface MessageSummary {
  id: string;
  object: "message";
  inbox_id: string;
  from: string;
  to: string;
  subject: string;
  received_at: string;
  size: number;
  attachment_count: number;
}

export interface Attachment {
  index: number;
  filename: string | null;
  content_type: string | null;
  size: number | null;
}

export interface Message extends MessageSummary {
  date: string;
  text: string;
  html: string;
  truncated: boolean;
  message_id: string | null;
  in_reply_to: string | null;
  references: string[];
  loopback: boolean;
  attachments: Attachment[];
}

export interface List<T> {
  object: "list";
  data: T[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface CreateInboxBody {
  domain?: string;
  local_part?: string;
  expires_in?: number;
}

export type ListMessagesQuery = {
  limit?: number;
  since?: string;
  cursor?: string;
};

/** One API error envelope: `{"error": {"type", "message", "request_id", "param"?}}`. */
export class SpecinboxError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    message: string,
    public readonly retryAfter?: number,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = "SpecinboxError";
  }
}

const HINTS: Record<string, string> = {
  unauthenticated: "The API key was rejected. Check SPECINBOX_API_KEY (a tm_live_ or tm_test_ key from https://specinbox.com/keys).",
  insufficient_scope: "The API key lacks a scope this tool needs (inboxes:read, inboxes:write or messages:read). Use a secret key or widen the restricted key.",
  ip_not_allowed: "This key has an IP allowlist and the current machine is not on it.",
  account_suspended: "The organization is suspended; contact support.",
  forbidden: "The key's mode does not allow this (for example a test-only route with a live key).",
  not_found: "No such object for this key: wrong id, another organization's id, or a live id used with a test key (and vice versa).",
  limit_reached: "The plan's active-inbox cap is reached. Delete an inbox with delete_inbox or upgrade the plan.",
  rate_limited: "Too many requests; wait and try again.",
  quota_exceeded: "The plan's monthly or daily quota is used up; it resets at the time Retry-After points to.",
  conflict: "Generated address collided or an identical request is still in progress; retry once.",
  invalid_request: "A parameter was rejected; fix the input named in the message.",
  payload_too_large: "The request body is over 64 KB.",
  unavailable: "Specinbox is temporarily unavailable; retry later.",
  server_error: "Specinbox had an internal error; retry later and include the request id if it persists.",
};

/** A readable, agent-facing sentence for an API error. */
export function describeError(err: SpecinboxError): string {
  const parts = [`Specinbox error ${err.type} (HTTP ${err.status}): ${err.message}`];
  const hint = HINTS[err.type];
  if (hint) parts.push(hint);
  if (err.retryAfter !== undefined) parts.push(`Retry after ${err.retryAfter} seconds.`);
  if (err.requestId) parts.push(`request_id ${err.requestId}`);
  return parts.join(" ");
}

export class SpecinboxClient {
  private readonly base: string;

  constructor(
    private readonly apiKey: string,
    apiUrl: string = DEFAULT_API_URL,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {
    this.base = apiUrl.replace(/\/+$/, "") + "/v1";
  }

  async request<T>(
    method: string,
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
      "User-Agent": `specinbox-mcp/${VERSION}`,
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";

    const res = await this.fetchImpl(url.toString(), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });

    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const err = ((json as { error?: Record<string, unknown> } | null)?.error ?? {}) as {
        type?: string;
        message?: string;
        request_id?: string;
      };
      const ra = res.headers.get("Retry-After");
      const retryAfter = ra !== null && /^\d+$/.test(ra.trim()) ? Number(ra) : undefined;
      throw new SpecinboxError(
        res.status,
        err.type ?? (res.status >= 500 ? "server_error" : "invalid_request"),
        err.message ?? `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
        retryAfter,
        err.request_id,
      );
    }
    return json as T;
  }

  createInbox(body: CreateInboxBody): Promise<Inbox> {
    return this.request<Inbox>("POST", "/inboxes", { body });
  }

  listMessages(inboxId: string, query: ListMessagesQuery = {}): Promise<List<MessageSummary>> {
    return this.request<List<MessageSummary>>("GET", `/inboxes/${encodeURIComponent(inboxId)}/messages`, { query });
  }

  getMessage(messageId: string): Promise<Message> {
    return this.request<Message>("GET", `/messages/${encodeURIComponent(messageId)}`);
  }

  deleteInbox(inboxId: string): Promise<void> {
    return this.request<void>("DELETE", `/inboxes/${encodeURIComponent(inboxId)}`);
  }
}
