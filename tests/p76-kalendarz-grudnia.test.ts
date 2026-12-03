// Paczka 76 (zadanie „Zapisywanie czasu w grudniu”, krok 32): kalendarz dni działa na krokach dziennych takich, jakie są:
// arkusz z kolumnami „Data” i „Czas” bez rodzaju (zwykły tekst) i kroki dni bez szkicu, zaplanowane terminem „w dniu”.
import { describe, it, expect } from "vitest";
import { Block as BlockSchema, type Block } from "@/lib/schema";
import { dayOf, isoDate, monthView, sheetMinutes, type DayStep } from "@/lib/sheet-month";

const COLS = ["Projekt", "Tytuł", "Kategoria", "Tagi", "Data", "Od", "Do", "Czas", "Rozliczalne"];
const textDraft = (date: string): Block => BlockSchema.parse({
  type: "draft", target: { app: "pirxey-time", where: "Wpisy", action: "create" }, body: "", columns: COLS, sheet: COLS.map(() => ({ kind: "text" })),
  rows: [["ShiftWow", "Daily", "Meeting", "", date, "09:00", "09:15", "0:15", "tak"], ["ShiftWow", "Ticket", "Dev", "", date, "09:15", "11:15", "2:00", "tak"]],
});
const planned = (d: number, status: DayStep["status"] = "todo"): DayStep & { tool: string } =>
  ({ id: "p" + d, title: `Zatwierdź wpisy czasu z ${d} grudnia`, status, blocks: null, tool: "pirxey-time", due: `2026-12-${String(d).padStart(2, "0")}`, dueKind: "on" });

describe("kalendarz grudnia na obecnych krokach", () => {
  it("kolumna „Data” i „Czas” zwykłym tekstem liczą się jak date i duration", () => {
    const s = { blocks: [textDraft("2026-12-01")] };
    expect(dayOf(s)).toBe("2026-12-01");
    expect(sheetMinutes(s.blocks[0] as Extract<Block, { type: "draft" }>)).toBe(135);
    expect(isoDate("1.12.2026")).toBe("2026-12-01");
    expect(dayOf({ blocks: [textDraft("")], due: "2026-12-01", dueKind: "on" })).toBe("2026-12-01");   // bez dat w wierszach: termin „w dniu”
  });
  it("kroki dni bez szkicu są zaplanowane, dzień z arkuszem ma stan i sumę", () => {
    const steps: DayStep[] = [
      { id: "d1", title: "Zatwierdź wpisy czasu z 1 grudnia", status: "draft", blocks: [textDraft("2026-12-01")], tool: "pirxey-time", due: "2026-12-01", dueKind: "on" },
      ...Array.from({ length: 30 }, (_, i) => planned(i + 2)),
      { id: "c", title: "Zleć w projekcie: dodaj kalendarz dni", status: "handoff", blocks: null, tool: "cloud" },
    ];
    const v = monthView({ title: "Zapisywanie czasu w grudniu", due: "2026-12-31", steps }, "2026-12-01")!;
    expect(v.label).toBe("grudzień 2026");
    expect(v.cells[0]).toMatchObject({ kind: "draft", rows: 2, minutes: 135, step: { id: "d1", no: 1 } });
    expect(v.cells[1]).toMatchObject({ kind: "planned", step: { id: "p2", no: 2 } });
    expect(v.planned).toBe(30);
    expect(v.missing).toEqual([]);
    // 4.12: minione dni robocze bez szkicu (2 i 3.12) liczą się jako brakujące, dalej z kartą swojego kroku
    const late = monthView({ title: "Zapisywanie czasu w grudniu", due: "2026-12-31", steps }, "2026-12-04")!;
    expect(late.cells[1].kind).toBe("missing");     // 2.12 minął bez szkicu
    expect(late.missing).toEqual(["2026-12-02", "2026-12-03"]);
  });
  it("zwykłe zadanie z terminami kroków nie dostaje kalendarza", () => {
    expect(monthView({ title: "Coś", due: null, steps: [planned(3)] }, "2026-12-01")).toBeNull();
  });
});
