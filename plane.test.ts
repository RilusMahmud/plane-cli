import { describe, expect, test } from "bun:test";
import { parseNumber, issueLabel, matchMembers } from "./plane.ts";

describe("parseNumber", () => {
  test("returns fallback when absent", () => {
    expect(parseNumber(undefined, 20, "--per-page")).toBe(20);
  });

  test("parses positive integers", () => {
    expect(parseNumber("5", 20, "--per-page")).toBe(5);
  });

  test("rejects non-integers", () => {
    expect(() => parseNumber("1.5", 20, "--per-page")).toThrow("integer");
    expect(() => parseNumber("abc", 20, "--per-page")).toThrow("integer");
  });

  test("rejects zero and negatives", () => {
    expect(() => parseNumber("0", 20, "--per-page")).toThrow("--per-page");
    expect(() => parseNumber("-5", 20, "--per-page")).toThrow("--per-page");
  });
});

describe("issueLabel", () => {
  test("joins project identifier, sequence, and name", () => {
    expect(
      issueLabel({ project__identifier: "DEMO", sequence_id: 123, name: "Fix login redirect" }),
    ).toBe("DEMO-123 Fix login redirect");
  });

  test("falls back through identifier variants and id", () => {
    expect(issueLabel({ project_identifier: "API", sequence_id: 7, name: "x" })).toBe("API-7 x");
    expect(issueLabel({ sequence_id: 7, name: "x" })).toBe("7 x");
    expect(issueLabel({ id: "uuid-1" })).toBe("uuid-1");
  });
});

describe("matchMembers", () => {
  const members = [
    { id: "u1", display_name: "Jane", email: "jane@example.com" },
    { id: "u2", display_name: "Ada", email: "ada@example.com" },
  ];

  test("no search returns all", () => {
    expect(matchMembers(members)).toHaveLength(2);
  });

  test("matches display name or email substring, case-insensitive", () => {
    expect(matchMembers(members, "jane")).toHaveLength(1);
    expect(matchMembers(members, "@example.com")).toHaveLength(2);
  });
});
