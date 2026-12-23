// Paczka 87 pkt 2: Archiwum jako kanwa (wariant A): porcje po 7 dni od najnowszych, puste tygodnie przeskakiwane, szukanie w bazie, grupy dniami
import { describe, it, expect, beforeAll } from "vitest";
import { dayTitle, groupDays, type ArchTile } from "@/lib/canvas/archive";

const DB = !!process.env.TEST_DATABASE_URL;

describe("dni archiwum", () => {
  const now = new Date("2026-12-11T21:30:00Z");   // 22:30 w Warszawie
  it("Dziś, Wczoraj i pełna data", () => {
    expect(dayTitle("2026-12-11", now)).toBe("Dziś");
    expect(dayTitle("2026-12-10", now)).toBe("Wczoraj");
    expect(dayTitle("2026-11-20", now)).toBe("Piątek, 20 listopada");
    expect(dayTitle("2025-11-20", now)).toMatch(/2025/);
  });
  it("grupuje kolejne kafelki tym samym dniem polskim i sumuje czas", () => {
    const it = (at: string, spent: number) => ({ tile: { id: at } as ArchTile["tile"], at, spent, note: null });
    // 23:30 UTC 10.12 = 00:30 11.12 w Warszawie
    const days = groupDays([it("2026-12-11T20:00:00Z", 10), it("2026-12-10T23:30:00Z", 5), it("2026-12-10T10:00:00Z", 0)], now);
    expect(days.map((d) => [d.key, d.items.length, d.spent])).toEqual([["2026-12-11", 2, 15], ["2026-12-10", 1, 0]]);
  });
});

describe.skipIf(!DB)("porcje archiwum z bazy", async () => {
  const repo = await import("@/lib/repo");
  const { sql } = await import("@/lib/db");
  let owner = "";
  beforeAll(async () => {
    owner = (await repo.ensureOwner()).id;
    await sql()`delete from tasks where owner_id = ${owner}`;
  });

  it("7 dni od ostatniego zamknięcia, puste tygodnie przeskoczone, kursor do końca", async () => {
    const at = ["2026-12-10T10:00:00Z", "2026-12-08T10:00:00Z", "2026-12-03T09:00:00Z", "2026-10-01T10:00:00Z"];
    for (const [i, d] of at.entries()) { const t = await repo.createTask(owner, { title: "Zrobione " + i, steps: [{ title: "K" }] }); await sql()`update tasks set done_at = ${d} where id = ${t.id}`; }
    const gone = await repo.createTask(owner, { title: "W koszu", steps: [{ title: "K" }] });
    await sql()`update tasks set done_at = '2026-12-09T10:00:00Z', deleted_at = now() where id = ${gone.id}`;
    await repo.createTask(owner, { title: "Otwarte" });

    const p1 = await repo.archivePage(owner, "2026-12-11T12:00:00Z");
    expect(p1.tasks.map((t) => t.title)).toEqual(["Zrobione 0", "Zrobione 1"]);   // 10.12 i 8.12; 3.12 09:00 już poza 7 dniami
    expect(p1.next).not.toBeNull();
    const p2 = await repo.archivePage(owner, p1.next!);
    expect(p2.tasks.map((t) => t.title)).toEqual(["Zrobione 2"]);
    const p3 = await repo.archivePage(owner, p2.next!);   // październik: przeskok przez puste tygodnie
    expect(p3.tasks.map((t) => t.title)).toEqual(["Zrobione 3"]);
    expect(p3.next).toBeNull();
    expect((await repo.archivePage(owner, "2026-10-01T09:00:00Z")).tasks).toEqual([]);
  });

  it("paczka 88: najnowsze zadanie z mikrosekundami nie wypada z pierwszej porcji", async () => {
    const t = await repo.createTask(owner, { title: "Świeżo zrobione", steps: [{ title: "K" }] });
    await sql()`update tasks set done_at = '2026-12-20T10:00:00.968497Z' where id = ${t.id}`;
    const p = await repo.archivePage(owner, "2026-12-20T10:00:01Z");
    expect(p.tasks.map((x) => x.title)).toEqual(["Świeżo zrobione"]);
    await sql()`delete from tasks where id = ${t.id}`;
  });

  it("szukanie w całym archiwum, bez kosza i otwartych", async () => {
    const hits = await repo.archivePage(owner, "2026-12-31T00:00:00Z", "zrobione 3");
    expect(hits.tasks.map((t) => t.title)).toEqual(["Zrobione 3"]);
    expect((await repo.archivePage(owner, "2026-12-31T00:00:00Z", "koszu")).tasks).toEqual([]);
    expect((await repo.archivePage(owner, "2026-12-31T00:00:00Z", "Otwarte")).tasks).toEqual([]);
  });
});
