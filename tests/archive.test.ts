import { describe, it, expect } from "vitest";
import { isArchivedDone, isLeaving } from "@/lib/search-core";

describe("archiwum ukończonych", () => {
  it("paczka 88: ukończone zadanie od razu należy do archiwum", () => {
    const now = Date.parse("2026-10-19T19:30:00Z");
    expect(isArchivedDone(null, now)).toBe(false);
    expect(isArchivedDone("2026-10-19T19:29:59Z", now)).toBe(true);
    expect(isArchivedDone("2026-10-19T19:25:00Z", now)).toBe(true);
  });
  it("paczka 88: świeżo zamknięte wraca na kanwę tylko na lot do przycisku Archiwum", () => {
    const now = Date.parse("2026-10-19T19:30:00Z");
    expect(isLeaving(null, now)).toBe(false);
    expect(isLeaving("2026-10-19T19:29:00Z", now)).toBe(true);
    expect(isLeaving("2026-10-19T19:19:00Z", now)).toBe(false);
  });
});
