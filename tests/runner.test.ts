// Przełącznik Claude | GPT (paczka 40, zadanie „Podłączenie GPT Codex do Task Hub”): pigułka „Agent” kieruje pracę mostka do Codex,
// gdy Mac zgłasza Codex gotowy; kroki z aplikacjami z konta Claude, kodem i plikami zostają przy Claude; limit GPT nie blokuje Claude'a.
// Część z bazą pomijana bez TEST_DATABASE_URL.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { agentBarOf, agentOfModel, agentsOf, codexEffort, codexStateOf, doerOf, gptCanStep, gptChoice, gptModelOf, localChoice, localModelOf, wantedAgent } from "@/lib/agent/runner";
import { agentKey } from "@/lib/schema";
import { modelLabel, runLabel, choiceOf, modelConfig, type ModelConfig } from "@/lib/agent/models";
import { codexWorkPrompt } from "@/lib/bridge";
import { CONNECTOR_NEED_RE, gptHandoffChat } from "@/lib/stepcard";

const MODELS = {
  choices: ["fable", "opus", "sonnet", "haiku"],
  levels: {
    strategy: { model: "opus", effort: "high", fallback: "fable" },
    analysis: { model: "opus", effort: "medium", fallback: "sonnet" },
    execution: { model: "sonnet", effort: "medium", fallback: "opus" },
    mechanics: { model: "haiku", effort: "low", fallback: "sonnet" },
  },
};

describe("przełącznik Claude | GPT: reguły", () => {
  it("ustawienia: domyślnie Claude, model GPT jako dane, stan Codex z pulsu mostka", () => {
    expect(gptModelOf({ gptModel: " gpt-5.5-codex " })).toBe("gpt-5.5-codex");
    expect(gptModelOf({ gptModel: "zły; model" })).toBe("");
    expect(codexStateOf({ codex: "ready" })).toBe("ready");
    expect(codexStateOf({})).toBe("unknown");
  });
  it("Codex robi dokument i research; aplikacje z konta Claude, kod, plik i model wybrany na karcie zostają przy Claude", () => {
    expect(gptCanStep({ tool: "claude" })).toBe(true);
    expect(gptCanStep({ tool: "browser" })).toBe(true);
    for (const tool of ["slack", "gmail", "clickup", "code", "file", "figma", "calendar"]) expect(gptCanStep({ tool })).toBe(false);
    expect(gptCanStep({ tool: "claude", modelPick: "sonnet" })).toBe(false);
  });
  it("grupa GPT: wysiłek z poziomu, bez zapasowego, osobny klucz i nazwa dla człowieka", () => {
    const cfg = modelConfig({ models: MODELS }) as ModelConfig;
    const c = gptChoice(choiceOf(cfg, "strategy"), "");
    expect(c).toMatchObject({ model: "gpt:", effort: "high", fallback: "", runner: "gpt", key: "gpt:|high" });
    expect(gptChoice(null, "gpt-5.5")).toMatchObject({ model: "gpt:gpt-5.5", effort: "medium", level: "analysis" });
    expect(modelLabel("gpt:")).toBe("GPT");
    expect(runLabel("gpt:gpt-5.5", "high")).toBe("GPT gpt-5.5 · wysoki");
    expect(codexEffort("xhigh")).toBe("high");
    expect(codexEffort("low")).toBe("low");
  });
  it("prompt Codex: tylko konektor Task Hub, bez kodu i plików, wysyłka zawsze jako szkic", () => {
    const p = codexWorkPrompt();
    expect(p).toContain("serwer MCP Task Hub");
    expect(p).toContain("list_work");
    expect(p).not.toContain("KROK Z KODEM");
    expect(p).toContain("szkic do zatwierdzenia");
  });
});

describe("paczka 84: agenci razem, domyślnie Claude", () => {
  it("włączniki: Claude i GPT domyślnie włączone, lokalny wyłączony; klucze agentów z różnych słów", () => {
    expect(agentsOf({})).toEqual({ claude: true, gpt: true, local: false });
    expect(agentsOf({ agents: { gpt: false, local: true } })).toEqual({ claude: true, gpt: false, local: true });
    expect(agentKey("Codex")).toBe("gpt");
    expect(agentKey("ollama")).toBe("local");
    expect(agentKey("nikt")).toBeNull();
  });
  it("kto robi: prośba kroku, potem zadania, inaczej Claude; krok z aplikacją zawsze Claude", () => {
    expect(wantedAgent(null, null)).toBe("claude");
    expect(wantedAgent({ agent: null }, { agent: "gpt" })).toBe("gpt");
    expect(wantedAgent({ agent: "local" }, { agent: "gpt" })).toBe("local");
    expect(doerOf("gpt", { tool: "claude" })).toBe("gpt");
    expect(doerOf("gpt", { tool: "slack" })).toBe("claude");
    expect(doerOf("local", { tool: "claude", need: { kind: "claude" } })).toBe("claude");
  });
  it("agent z modelu biegu, grupa lokalna i pigułka liczą biegi", () => {
    expect(agentOfModel("gpt:")).toBe("gpt");
    expect(agentOfModel("local:gpt-oss:20b")).toBe("local");
    expect(agentOfModel("opus")).toBe("claude");
    expect(localModelOf({})).toBe("gpt-oss:20b");
    expect(localChoice(null, "gpt-oss:20b")).toMatchObject({ model: "local:gpt-oss:20b", runner: "local", fallback: "" });
    expect(modelLabel("local:gpt-oss:20b")).toBe("Lokalny gpt-oss:20b");
    const bar = agentBarOf({ agents: { local: true } }, { alive: true, meta: { codex: "ready", local: "missing" }, runs: [{ model: "opus" }, { model: "gpt:" }, { model: "sonnet" }] });
    expect(bar.busy).toEqual({ claude: 2, gpt: 1, local: 0 });
    expect(bar.ready).toEqual({ claude: true, gpt: true, local: false });
  });
  it("prompt agenta lokalnego: bez wyszukiwarki", () => {
    const p = codexWorkPrompt({ local: true });
    expect(p).toContain("modelem lokalnym");
    expect(p).not.toContain("i wyszukiwarkę internetową");
  });
});

describe("paczka 77: GPT bez konektora oddaje krok Claude'owi", () => {
  it("powód z konektorem rozpoznany, dymek mówi, że zrobi Claude i Piotr nic nie musi robić", () => {
    expect(CONNECTOR_NEED_RE.test("Potrzebny konektor ClickUp z konta Claude.")).toBe(true);
    expect(CONNECTOR_NEED_RE.test("nie rozumiem opisu")).toBe(false);
    const t = gptHandoffChat("Sprawdź granice ról", "potrzebny konektor ClickUp");
    expect(t).toBe("GPT nie ma dostępu do ClickUpa w kroku „Sprawdź granice ról”, więc zrobi go Claude. Nic nie musisz robić.");
    expect(gptHandoffChat("Krok", "potrzebny konektor")).toContain("aplikacji potrzebnej");
  });
  it("prompt Codex: krok z aplikacją oddaje bez blocked, przejdzie do Claude'a", () => {
    expect(codexWorkPrompt()).toContain("przejdzie sam do Claude'a");
  });
});

vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/session", async (orig) => ({ ...(await orig<typeof import("@/lib/session")>()), requireOwner: async () => (await import("@/lib/repo")).ensureOwner() }));

describe.skipIf(!process.env.TEST_DATABASE_URL)("przełącznik Claude | GPT: mostek i konektor", async () => {
  const repo = await import("@/lib/repo");
  const { sql } = await import("@/lib/db");
  const run = await import("@/app/api/bridge/run/route");
  const runId = await import("@/app/api/bridge/run/[id]/route");
  const work = await import("@/app/api/bridge/work/route");
  const mcp = await import("@/app/api/mcp/route");
  const actions = await import("@/app/actions");
  let owner = "", tok = "";
  const H = (t: string) => ({ Authorization: `Bearer ${t}` });
  const call = async (t: string, name: string, args: Record<string, unknown>) => {
    const r = await mcp.POST(new Request("http://x/api/mcp", { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
    const msgs = (await r.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    const m = msgs.find((x) => x.id === 1);
    return ((m?.result?.content ?? []) as { text?: string }[]).map((c) => c.text ?? "").join("\n") + (m?.error ? m.error.message : "");
  };
  const pulse = async (codex: string) => work.GET(new Request(`http://x/api/bridge/work?host=mini&runner=claude&state=idle&v=2&codex=${codex}`, { headers: H(tok) }));
  const postRun = async () => run.POST(new Request("http://x/api/bridge/run", { method: "POST", headers: H(tok), body: JSON.stringify({ bridge: "mini", v: 2, kind: "work" }) }));
  const patch = async (id: string, body: Record<string, unknown>) => runId.PATCH(new Request("http://x/api/bridge/run/x", { method: "PATCH", headers: H(tok), body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  const closeOpen = async () => { const open = (await repo.bridgeStatus(owner, 0)).run; if (open) await repo.endBridgeRun(owner, open.id, "done"); };

  beforeAll(async () => {
    owner = (await repo.ensureOwner()).id;
    await sql()`delete from tasks where owner_id = ${owner}`;
    await sql()`delete from bridge_runs where owner_id = ${owner}`;
    await sql()`delete from api_tokens where owner_id = ${owner}`;
    await sql()`delete from chat_messages where owner_id = ${owner}`;
    await repo.setUserSettings(owner, { models: MODELS, modelLimits: {}, agents: null, gptModel: null, localModel: null });
    tok = await repo.createApiToken(owner, "mini", "bridge");
  });
  afterAll(async () => {
    await repo.setUserSettings(owner, { modelLimits: {}, agents: null, gptModel: null, localModel: null });
    await sql().end({ timeout: 2 });
  });

  it("domyślnie Claude; GPT tylko dla zadania, które o niego prosi; krok ze Slackiem i tak Claude; wyłączony GPT nic nie bierze", async () => {
    const fresh = await repo.createTask(owner, { title: "Nowy pomysł" });
    const forGpt = await repo.createTask(owner, { title: "Pomysł dla GPT", agent: "gpt" });
    const mixed = await repo.createTask(owner, { title: "Raport", agent: "gpt", steps: [{ title: "Przeczytaj wątek", tool: "slack", workLevel: "analysis" }] });

    // Mac bez Codex: zadanie dla GPT czeka, Claude robi swoje
    expect((await pulse("missing")).status).toBe(200);
    let b = await (await postRun()).json();
    expect(b).toMatchObject({ runner: "claude", model: "opus", level: "strategy" });
    let lw = await call(b.token, "list_work", {});
    expect(lw).toContain(fresh.id);
    expect(lw).not.toContain(forGpt.id);
    await closeOpen();

    // Codex gotowy: rozpisanie zadania dla GPT w Codex, z tokenem biegu, blokadą narzędzi chmury i wysiłkiem z poziomu
    await repo.setUserSettings(owner, { gptModel: "gpt-5.5-codex" });
    await pulse("ready");
    await repo.setUserSettings(owner, { queueOrder: [`task:${forGpt.id}`] });
    b = await (await postRun()).json();
    expect(b).toMatchObject({ runner: "codex", local: false, model: "gpt-5.5-codex", effort: "high", fallbackModel: "", level: "strategy", modelLabel: "GPT gpt-5.5-codex · wysoki" });
    expect(b.disabledTools).toContain("cloud_work");
    lw = await call(b.token, "list_work", {});
    expect(lw).toContain(forGpt.id);
    expect(lw).not.toContain(fresh.id);
    expect(lw).not.toContain(mixed.steps[0].id);
    expect((await repo.getBridgeRun(owner, b.run.id))?.model).toBe("gpt:gpt-5.5-codex");
    await closeOpen();
    await repo.setUserSettings(owner, { queueOrder: [] });

    // GPT wyłączony w pigułce: zadanie dla GPT nie wchodzi do kolejki, krok ze Slackiem robi Claude
    await actions.setAgentOn("gpt", false);
    expect(agentsOf(await repo.userSettings(owner)).gpt).toBe(false);
    b = await (await postRun()).json();
    expect(b.runner).toBe("claude");
    lw = await call(b.token, "list_work", {});
    expect(lw).not.toContain(forGpt.id);
    await closeOpen();
    await actions.setAgentOn("gpt", true);
    await sql()`delete from tasks where id in (${fresh.id}, ${forGpt.id}, ${mixed.id})`;
  });

  it("agent lokalny: Codex z modelem z Ollamy, tylko gdy włączony i Mac zgłasza Ollamę", async () => {
    const t = await repo.createTask(owner, { title: "Proste podsumowanie", agent: "local" });
    await work.GET(new Request("http://x/api/bridge/work?host=mini&runner=claude&state=idle&v=2&codex=auth&local=ready", { headers: H(tok) }));
    expect((await (await postRun()).json()).runner ?? "none").not.toBe("codex");   // wyłączony
    await closeOpen();
    await actions.setAgentOn("local", true);
    const b = await (await postRun()).json();
    expect(b).toMatchObject({ runner: "codex", local: true, model: "gpt-oss:20b" });
    expect(b.prompt).toContain("modelem lokalnym");
    await closeOpen();
    await actions.setAgentOn("local", false);
    await sql()`delete from tasks where id = ${t.id}`;
  });

  it("sprawdzenie na życzenie: krok zrobiony przez Claude'a ze sprawdzeniem GPT idzie do GPT, check_step zapisuje uwagi", async () => {
    const t = await repo.createTask(owner, { title: "Analiza ofert", steps: [{ title: "Porównaj oferty", tool: "claude", workLevel: "analysis", checkBy: "gpt" }] });
    const st = t.steps[0];
    expect(st.checkBy).toBe("gpt");
    await repo.updateStep(st.id, { status: "done", doneBy: "agent", doneAt: new Date().toISOString(), report: "Tabela ofert." });
    await pulse("ready");
    const b = await (await postRun()).json();
    expect(b).toMatchObject({ runner: "codex", level: "analysis" });
    const lw = await call(b.token, "list_work", {});
    expect(lw).toContain("KROKI DO SPRAWDZENIA");
    expect(lw).toContain(st.id);
    expect(await call(b.token, "check_step", { stepId: st.id, ok: false, notes: "Brak ceny w ofercie B.\nZła data." })).toContain("Zapisano");
    const after = (await repo.getTask(owner, t.id))!.steps[0];
    expect(after.check).toMatchObject({ by: "gpt", ok: false });
    const chat = await repo.listChat(owner, t.id, 5);
    expect(chat.some((m) => m.text.includes("GPT sprawdził krok") && m.text.includes("2 uwagi"))).toBe(true);
    await closeOpen();
    // sprawdzony: nie wraca do kolejki
    const b2 = await (await postRun()).json();
    if (b2.token) expect(await call(b2.token, "list_work", {})).not.toContain("KROKI DO SPRAWDZENIA");
    await closeOpen();
    await sql()`delete from tasks where id = ${t.id}`;
  });
});
