// Convenience extraction for agents: OTP-looking codes and links in a message.

// ponytail: 4-8 digit runs not glued to other digits or dashes. Catches the
// common "Your code is 424242"; misses codes split with spaces ("123 456") and
// alphanumeric codes. Add those shapes when a real sender needs them.
const OTP_RE = /(?<![\d-])\d{4,8}(?![\d-])/g;
const URL_RE = /https?:\/\/[^\s<>"'()\[\]]+/gi;
const HREF_RE = /href\s*=\s*["']([^"']+)["']/gi;

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}

/** Codes from subject first (the most reliable spot), then body, in order of appearance. */
export function extractOtpCodes(...sources: string[]): string[] {
  const out: string[] = [];
  for (const s of sources) {
    for (const m of s.matchAll(OTP_RE)) out.push(m[0]);
  }
  return dedupe(out);
}

/** http(s) URLs from plain text plus href targets from HTML, trailing punctuation trimmed. */
export function extractLinks(text: string, html = ""): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) out.push(m[0].replace(/[.,;:!?]+$/, ""));
  for (const m of html.matchAll(HREF_RE)) {
    const href = m[1].replace(/&amp;/g, "&");
    if (/^https?:\/\//i.test(href)) out.push(href);
  }
  return dedupe(out);
}

/** HTML to rough plain text, for OTP extraction when a mail has no text part. */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}
