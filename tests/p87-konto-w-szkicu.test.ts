import { describe, expect, it } from "vitest";
import { accountChoice, connectorIssue, connectorProblem, sendServers } from "@/lib/bridge";
import type { Connection } from "@/lib/schema";

// paczka 87, pkt 3 (zadanie „Wybór konta w szkicu”): konto ze szkicu albo sugerowane, zawsze lista do wyboru, bez fałszywego „wybierz konto”;
// karta, zgoda i wysyłka z Maca liczą konto tą samą funkcją
const c = (o: Partial<Connection>): Connection => ({ id: "x", app: "slack", label: "Slack", account: null, companyId: null, sphere: "work", provider: "claude-code", kind: "mcp", state: "active", source: "bridge", host: "dom", url: null, meta: {}, seenAt: null, ...o });
const PW = "pw";
const conns = [
  c({ id: "sp", label: "slack-pirxey", meta: { server: "slack-pirxey" }, companyId: PW }),
  c({ id: "sw", label: "slack-widelab", meta: { server: "slack-widelab" }, companyId: PW }),
  c({ id: "sw2", label: "slack-widelab", meta: { server: "slack-widelab" }, companyId: PW, host: "praca" }),
  c({ id: "gm", app: "gmail", label: "Gmail", provider: "claude", meta: { server: "claude.ai Gmail" }, companyId: PW }),
  c({ id: "gw", app: "google", label: "google-widelab", meta: { server: "google-widelab" }, companyId: PW }),
  c({ id: "gv", app: "google", label: "google-veloza", meta: { server: "google-veloza" }, companyId: "vel" }),
];
const t = (app: string, o: Partial<{ connectionId: string | null; host: string | null; companyId: string | null; where: string | null }> = {}) => ({ app, connectionId: null, host: null, companyId: PW, where: null, ...o });

describe("konto w szkicu", () => {
  it("szkic nazywa połączenie (slack-widelab): to jest wybór, bez pytania, wysyła tylko z niego", () => {
    const ch = accountChoice(conns, t("slack-widelab"));
    expect(ch).toMatchObject({ pinned: true, pick: { id: "sw" } });
    expect(ch.options.map((x) => x.id)).toEqual(["sp", "sw"]);   // ten sam serwer na dwóch Macach to jedno konto na liście
    expect(sendServers(conns, t("slack-widelab", { host: "dom" }))).toEqual(["slack-widelab"]);
    expect(connectorProblem(conns, t("slack-widelab"))).toBeNull();
    expect(connectorIssue(conns, [], t("slack-widelab"))).toBeNull();
  });
  it("sam „slack” przy dwóch kontach firmy: jedno sugerowane (słowo z „dokąd”, inaczej pierwsze), nie blokuje zgody", () => {
    expect(accountChoice(conns, t("slack", { where: "https://widelabstudio.slack.com/archives/C06FARLLC1X" }))).toMatchObject({ pinned: false, pick: { id: "sw" } });
    expect(accountChoice(conns, t("slack"))).toMatchObject({ pinned: false, pick: { id: "sp" } });
    expect(sendServers(conns, t("slack", { where: "kanał na widelabstudio.slack.com" }))).toEqual(["slack-widelab"]);
    expect(connectorIssue(conns, [], t("slack"))).toBeNull();
  });
  it("konto wskazane w kroku wygrywa z sugestią i działa na każdym Macu z tym samym serwerem", () => {
    expect(accountChoice(conns, t("slack", { connectionId: "sp", where: "widelabstudio.slack.com" }))).toMatchObject({ pinned: true, pick: { id: "sp" } });
    expect(sendServers(conns, t("slack", { connectionId: "sw", host: "praca" }))).toEqual(["slack-widelab"]);
  });
  it("poczta: konto Google też do wyboru; sugerowana dokładna aplikacja, konto innej firmy tylko po wyborze", () => {
    const ch = accountChoice(conns, t("gmail"));
    expect(ch.pick?.id).toBe("gm");
    expect(ch.options.map((x) => x.id)).toEqual(["gm", "gw", "gv"]);
    expect(accountChoice(conns, t("gmail", { companyId: "vel" })).pick?.id).toBe("gv");
    expect(sendServers(conns, t("gmail", { connectionId: "gw" }))).toEqual(["google-widelab"]);
  });
  it("bez żadnego konektora dalej jasna odmowa", () => {
    expect(connectorProblem(conns, t("figma"))).toMatchObject({ kind: "none" });
    expect(accountChoice(conns, t("figma"))).toMatchObject({ pick: null, options: [] });
  });
});
