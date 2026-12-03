// Paczka 79: krok decyzji Piotra bez pytania na kartce (po równoległych krokach agenta nikt jej nie wypełniał) dostaje osobną pozycję
// kolejki, która układa kartkę: cel, pytania z opcjami albo instrukcję
import { describe, it, expect } from "vitest";
import { needsOwnerCard } from "@/lib/schema";
import { CARD_SECTION, DECISION_RULE, QUEUE_KINDS } from "@/lib/agent/work";

const st = (p: Record<string, unknown>) => ({ tool: "manual", title: "Zdecyduj o ustawieniach", status: "todo", dependsOn: ["a"], blocks: [], ...p }) as Parameters<typeof needsOwnerCard>[0];

describe("kartka kroku Piotra do ułożenia", () => {
  it("krok decyzji bez pytania czeka na kartkę, z pytaniem już nie", () => {
    expect(needsOwnerCard(st({}))).toBe(true);
    expect(needsOwnerCard(st({ blocks: [{ type: "text", body: "x" }] }))).toBe(true);
    expect(needsOwnerCard(st({ blocks: [{ type: "question", text: "?", options: [{ label: "A" }, { label: "B" }] }] }))).toBe(false);
    expect(needsOwnerCard(st({ dependsOn: [] }))).toBe(true);   // decyzja na start zadania też
  });
  it("inny krok Piotra: tylko po krokach agenta i z pustą kartką", () => {
    expect(needsOwnerCard(st({ title: "Zainstaluj aplikację" }))).toBe(true);
    expect(needsOwnerCard(st({ title: "Zainstaluj aplikację", dependsOn: [] }))).toBe(false);
    expect(needsOwnerCard(st({ title: "Zainstaluj aplikację", blocks: [{ type: "text", body: "x" }] }))).toBe(false);
  });
  it("nie dotyczy kroków agenta ani zrobionych", () => {
    expect(needsOwnerCard(st({ tool: "slack" }))).toBe(false);
    expect(needsOwnerCard(st({ status: "done" }))).toBe(false);
  });
  it("polecenie dla agenta: cel, pytania z opcjami, bez zostawiania decyzji bez pytania", () => {
    expect(CARD_SECTION).toContain("Cel tego kroku");
    expect(CARD_SECTION).toContain("klocek question");
    expect(CARD_SECTION).toContain("Nigdy nie zostawiaj kroku decyzji bez klocka question");
    expect(DECISION_RULE).toContain("KARTKI KROKÓW PIOTRA DO UŁOŻENIA");
    expect(QUEUE_KINDS.card).toBe("kartka Twojego kroku");
  });
});
