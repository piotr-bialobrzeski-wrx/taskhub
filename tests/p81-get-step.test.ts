import { describe, expect, it } from "vitest";
import { cardBody, cardText, pageText, STEP_PAGE } from "@/lib/agent/context";
import type { Block, Step } from "@/lib/schema";

// paczka 81: długą kartkę kroku agent czyta w całości przez get_step (po kawałkach), a get_task mówi, które kartki uciął albo pominął
describe("paczka 81: pełny odczyt długiej kartki kroku", () => {
  const big = (n: number): Block => ({ type: "free", markdown: "x".repeat(n) } as Block);
  it("cardBody daje całą kartkę bez ucinania", () => {
    const s = { blocks: [big(30_000), { type: "link", links: [{ title: "Epic", url: "https://example.com/e" }] } as Block] } as Pick<Step, "blocks">;
    const b = cardBody(s);
    expect(b.length).toBeGreaterThan(30_000);
    expect(b).toContain("[1] link: Epic (https://example.com/e)");
  });
  it("krótki tekst idzie bez nagłówka części", () => {
    expect(pageText("abc")).toBe("abc");
  });
  it("długi tekst w częściach z offsetem dalszego ciągu; części składają się w całość", () => {
    const full = Array.from({ length: 3000 }, (_, i) => `linia ${i} ` + "y".repeat(40)).join("\n");
    expect(full.length).toBeGreaterThan(STEP_PAGE * 2);
    let off = 0, joined = "", parts = 0;
    for (;;) {
      const p = pageText(full, off);
      parts++;
      const m = /^\[część: znaki (\d+)–(\d+) z (\d+)\]\n/.exec(p)!;
      expect(Number(m[1])).toBe(off);
      const next = /\[ciąg dalszy: get_step z offset = (\d+);/.exec(p);
      const body = p.slice(m[0].length).replace(/\n\[(ciąg dalszy|koniec)[^\n]*$/, "");
      joined += body;
      if (!next) { expect(p.endsWith("[koniec]")).toBe(true); break; }
      off = Number(next[1]);
      expect(parts).toBeLessThan(10);
    }
    expect(joined).toBe(full);
    expect(parts).toBeGreaterThanOrEqual(3);
  });
  it("get_task wymienia pominięte i ucięte kartki z odnośnikiem do get_step", () => {
    const st = (id: string, n: number) => ({ id, title: "Opisz " + id, tool: "claude", status: "done", dependsOn: [], blocks: [big(n)] }) as unknown as Step;
    const open = { id: "o", title: "Sprawdź", tool: "claude", status: "todo", dependsOn: ["a", "b", "c", "d", "e"], blocks: [] } as unknown as Step;
    const cut = cardText([open, st("a", 2900), st("e", 9000)]);
    expect(cut).toContain("get_step ze stepId „e” pokaże całą kartkę");
    const t = cardText([open, st("a", 2900), st("b", 2900), st("c", 2900), st("d", 2900), st("e", 2900)]);
    expect(t).toContain("POMINIĘTE KARTKI ZROBIONYCH KROKÓW");
    expect(t).toContain("- e „Opisz e”");
  });
});
