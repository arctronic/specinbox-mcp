import { describe, expect, test } from "vitest";
import { extractLinks, extractOtpCodes, stripHtml } from "./extract.js";

describe("extractOtpCodes", () => {
  test("finds 4 to 8 digit codes, subject first, deduped", () => {
    expect(extractOtpCodes("Your verification code is 424242", "Your verification code is 424242\n\nVerify: https://example.com/verify?code=424242\n")).toEqual(["424242"]);
    expect(extractOtpCodes("Welcome", "Use 1234 or 98765432 to continue")).toEqual(["1234", "98765432"]);
    expect(extractOtpCodes("Code 918273", "Your code is 731942")).toEqual(["918273", "731942"]);
  });

  test("ignores runs outside 4 to 8 digits and digits glued to dashes", () => {
    expect(extractOtpCodes("", "order 123 and 123456789 and +1-555-0100-2222")).toEqual([]);
  });
});

describe("extractLinks", () => {
  test("pulls URLs from text (trailing punctuation trimmed) and hrefs from HTML", () => {
    const text = "Verify: https://example.com/verify?code=424242.\nOr visit http://example.org/x, thanks";
    const html = '<p><a href="https://example.com/verify?code=424242&amp;x=1">Verify</a> <a href="mailto:a@b.c">m</a></p>';
    expect(extractLinks(text, html)).toEqual(["https://example.com/verify?code=424242", "http://example.org/x", "https://example.com/verify?code=424242&x=1"]);
  });

  test("returns an empty list when there are none", () => {
    expect(extractLinks("no links here")).toEqual([]);
  });
});

test("stripHtml drops tags, scripts and entities", () => {
  expect(stripHtml("<style>p{}</style><p>Your code is <strong>424242</strong>&nbsp;now</p><script>x()</script>")).toBe("Your code is 424242 now");
});
