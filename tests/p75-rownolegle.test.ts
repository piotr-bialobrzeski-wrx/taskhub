// Paczka 75: kilka biegów mostka naraz. Każdy bieg nowej aplikacji bierze jedną pozycję kolejki i blokuje jej krok (albo całe zadanie
// przy rozpisaniu i wiadomości do zadania); kroki czekają na siebie tylko przez strzałki; stara aplikacja dalej pracuje sama.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { conflicts, freeItems, parOf, runFor, runForStep, type Claim } from "@/lib/parallel";
import type { BridgeRun } from "@/lib/repo";

const DB = !!process.env.TEST_DATABASE_URL;
const c = (key: string | null, taskId: string | null, stepId: string | null = null): Claim => ({ key, taskId, stepId });
const run = (p: Partial<BridgeRun>): BridgeRun => ({ id: "r" + Math.random(), bridge: "mini", startedAt: new Date().toISOString(), touchedAt: "", endedAt: null, outcome: null, note: null, taskId: null, stepId: null, ...p });

describe("kolizje biegów", () => {
  it("różne kroki jednego zadania mogą iść naraz, ten sam krok nie", () => {
    expect(conflicts(c("step:a", "T", "a"), c("step:b", "T", "b"))).toBe(false);
    expect(conflicts(c("step:a", "T", "a"), c("send:a", "T", "a"))).toBe(true);
    expect(conflicts(c("answer:q", "T", "a"), c("step:a", "T", "a"))).toBe(true);
  });
  it("rozpisanie i wiadomość do całego zadania blokują całe zadanie; inne zadania idą dalej", () => {
    expect(conflicts(c("task:T", "T"), c("step:a", "T", "a"))).toBe(true);
    expect(conflicts(c("chat:T", "T"), c("step:a", "T", "a"))).toBe(true);
    expect(conflicts(c("chat:T", "T"), c("step:x", "U", "x"))).toBe(false);
  });
  it("główna kanwa koliduje tylko ze sobą; stary bieg bez pozycji ze wszystkim", () => {
    expect(conflicts(c("chat:canvas", null), c("task:T", "T"))).toBe(false);
    expect(conflicts(c("chat:canvas", null), c("chat:canvas", null))).toBe(true);
    expect(conflicts(c(null, null), c("step:x", "U", "x"))).toBe(true);
  });
  it("wolne pozycje: bez kolizji i bez zatrzymanych przez Piotra", () => {
    const items = [c("step:a", "T", "a"), c("step:b", "T", "b"), c("task:U", "U"), c("step:z", "Z", "z")];
    expect(freeItems(items, [c("step:a", "T", "a")], new Set(["step:z"])).map((x) => x.key)).toEqual(["step:b", "task:U"]);
  });
  it("liczba biegów: 1–10, bez niej stara aplikacja", () => {
    expect(parOf(5)).toBe(5); expect(parOf("3")).toBe(3); expect(parOf(50)).toBe(10); expect(parOf(0)).toBeNull(); expect(parOf(undefined)).toBeNull();
  });
  it("bieg dla miejsca: bieg tego zadania; przy wolnym miejscu nic (praca ruszy od razu); przy komplecie pierwszy", () => {
    const a = run({ lockTask: "T", item: "step:a", lockStep: "a" }), b = run({ lockTask: "U", item: "task:U", steps: { x: { first: "", at: "", what: "" } } });
    expect(runFor({ runs: [a, b], meta: { par: "5" } }, "U")).toBe(b);
    expect(runFor({ runs: [a, b], meta: { par: "5" } }, "V")).toBeNull();
    expect(runFor({ runs: [a, b], meta: { par: "2" } }, "V")).toBe(a);
    expect(runFor({ runs: [a], meta: {} }, "V")).toBe(a);   // stara aplikacja: jeden bieg, na niego się czeka
    expect(runForStep([a, b], "T", "a")).toBe(a);
    expect(runForStep([a, b], "U", "x")).toBe(b);
  });
});

describe.skipIf(!DB)("biegi naraz na serwerze", async () => {
  const repo = await import("@/lib/repo");
  const { sql } = await import("@/lib/db");
  const work = await import("@/app/api/bridge/work/route");
  const runRoute = await import("@/app/api/bridge/run/route");
  const runId = await import("@/app/api/bridge/run/[id]/route");
  const mcp = await import("@/app/api/mcp/route");
  let owner = "", tok = "";
  const H = (t: string) => ({ Authorization: `Bearer ${t}` });
  const postRun = async (body: Record<string, unknown>) => runRoute.POST(new Request("http://x/api/bridge/run", { method: "POST", headers: H(tok), body: JSON.stringify(body) }));
  const patch = async (id: string, body: Record<string, unknown>) => runId.PATCH(new Request("http://x/api/bridge/run/x", { method: "PATCH", headers: H(tok), body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  const getWork = async (q: string) => (await work.GET(new Request(`http://x/api/bridge/work${q}`, { headers: H(tok) }))).json();
  const callTool = async (t: string, name: string, args: Record<string, unknown>) => {
    const r = await mcp.POST(new Request("http://x/api/mcp", { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
    const msgs = (await r.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    const m = msgs.find((x) => x.id === 1);
    return { text: ((m?.result?.content ?? []) as { text?: string }[]).map((x) => x.text ?? "").join("\n"), isError: !!m?.result?.isError || !!m?.error };
  };
  const clean = async () => { await sql()`delete from bridge_runs where owner_id = ${owner}`; await sql()`delete from tasks where owner_id = ${owner}`; await sql()`delete from chat_messages where owner_id = ${owner}`; };

  beforeAll(async () => {
    owner = (await repo.ensureOwner()).id;
    await sql()`delete from api_tokens where owner_id = ${owner}`;
    await clean();
    tok = await repo.createApiToken(owner, "mini", "bridge");
  });
  afterAll(async () => { await clean(); await sql().end({ timeout: 2 }); });

  it("stara aplikacja: jeden bieg i nic obok; nowa nie rusza, gdy pracuje stary bieg", async () => {
    await clean();
    const t = await repo.createTask(owner, { title: "Dwa kroki", steps: [{ title: "Przeczytaj A", tool: "gmail" }, { title: "Przeczytaj B", tool: "gmail" }] });
    const old = await (await postRun({ bridge: "mini", v: 2, kind: "work" })).json();
    expect(old.run.item).toBeNull();
    expect((await postRun({ bridge: "mini", v: 2, kind: "work" })).status).toBe(409);
    expect((await postRun({ bridge: "mini", v: 2, kind: "work", par: 5 })).status).toBe(204);   // stary bieg blokuje wszystko
    await patch(old.run.id, { outcome: "done" });
    expect(t.steps.length).toBe(2);
  });

  it("nowa aplikacja: kroki bez strzałki idą naraz, krok ze strzałką czeka, limit miejsc działa, ten sam krok nigdy dwa razy", async () => {
    await clean();
    const t = await repo.createTask(owner, { title: "Research", steps: [{ title: "Zbadaj A", tool: "gmail" }, { title: "Zbadaj B", tool: "gmail" }, { title: "Podsumuj", tool: "gmail", dependsOn: ["n1", "n2"] }] });
    const [a, b, sum] = t.steps;
    const w = await getWork("?host=mini&v=2&par=2");
    expect(w.slots.par).toBe(2);
    expect(w.slots.items.filter((x: { free: boolean }) => x.free).map((x: { key: string }) => x.key)).toEqual([`step:${a.id}`, `step:${b.id}`]);   // „Podsumuj” czeka na strzałki
    const r1 = await (await postRun({ bridge: "mini", v: 2, kind: "work", par: 2 })).json();
    const r2 = await (await postRun({ bridge: "mini", v: 2, kind: "work", par: 2 })).json();
    expect([r1.item.key, r2.item.key].sort()).toEqual([`step:${a.id}`, `step:${b.id}`].sort());
    expect(r1.run.lockStep).toBe(r1.item.stepId);
    expect((await postRun({ bridge: "mini", v: 2, kind: "work", par: 2 })).status).toBe(409);   // dwa miejsca zajęte
    expect((await postRun({ bridge: "mini", v: 2, kind: "work", par: 5 })).status).toBe(204);   // wolne miejsce, ale nic wolnego do wzięcia
    const w2 = await getWork("?host=mini&v=2&par=5");
    expect(w2.slots.running).toBe(2); expect(w2.slots.items.every((x: { free: boolean }) => !x.free)).toBe(true);
    // lista pracy biegu: tylko jego pozycja
    const lw = await callTool(r1.token, "list_work", {});
    expect(lw.text).toContain("TEN BIEG ROBI JEDNĄ POZYCJĘ");
    expect(lw.text).toContain(r1.item.stepId); expect(lw.text).not.toContain(r2.item.stepId);
    // bieg nie zmienia kroku drugiego biegu
    const blocked = await callTool(r1.token, "start_step", { stepId: r2.item.stepId });
    expect(blocked.isError).toBe(true); expect(blocked.text).toContain("inny bieg");
    // po obu krokach „Podsumuj” jest wolne
    for (const r of [r1, r2]) { const tt = (await repo.getTask(owner, t.id))!; await repo.completeStep(owner, tt, tt.steps.find((s) => s.id === r.item.stepId)!, { report: "ok" }); await patch(r.run.id, { outcome: "done" }); }
    const r3 = await (await postRun({ bridge: "mini", v: 2, kind: "work", par: 2 })).json();
    expect(r3.item.key).toBe(`step:${sum.id}`);
    await patch(r3.run.id, { outcome: "done" });
  });

  it("rozpisanie blokuje swoje zadanie, inne zadania idą obok; zatrzymanie jednego biegu nie wstrzymuje reszty", async () => {
    await clean();
    const t1 = await repo.createTask(owner, { title: "Bez kroków" });
    const t2 = await repo.createTask(owner, { title: "Z krokiem", steps: [{ title: "Przeczytaj maila", tool: "gmail" }] });
    const r1 = await (await postRun({ bridge: "mini", v: 2, kind: "work", par: 5 })).json();
    const r2 = await (await postRun({ bridge: "mini", v: 2, kind: "work", par: 5 })).json();
    const keys = [r1.item.key, r2.item.key].sort();
    expect(keys).toEqual([`step:${t2.steps[0].id}`, `task:${t1.id}`].sort());
    const brk = r1.item.key === `task:${t1.id}` ? r1 : r2;
    expect(brk.run.lockStep).toBeNull(); expect(brk.run.lockTask).toBe(t1.id);
    // rozpisanie dodaje kroki: żaden inny bieg nie bierze ich, póki rozpisanie trwa
    await repo.addSteps(t1.id, [{ title: "Nowy krok", tool: "gmail" }]);
    expect((await postRun({ bridge: "mini", v: 2, kind: "work", par: 5 })).status).toBe(204);
    // „Zatrzymaj” przy rozpisaniu: ta pozycja czeka, drugi bieg pracuje dalej, mostek nie stoi
    expect(await repo.stopRun(owner, brk.run.id)).toBeTruthy();
    expect(await repo.stopPause(owner)).toBeNull();
    expect((await repo.stoppedItems(owner)).has(`task:${t1.id}`)).toBe(true);
  });

  it("wiadomości wracają do kolejki tylko z zadania biegu, który je wziął", async () => {
    await clean();
    const ta = await repo.createTask(owner, { title: "Zadanie A", steps: [{ title: "Krok", tool: "gmail" }] });
    const tb = await repo.createTask(owner, { title: "Zadanie B", steps: [{ title: "Krok", tool: "gmail" }] });
    await repo.addChat(owner, ta.id, "user", "Zmień A");
    await repo.addChat(owner, tb.id, "user", "Zmień B");
    const ra = await (await postRun({ bridge: "mini", v: 2, kind: "work", par: 5 })).json();
    const rb = await (await postRun({ bridge: "mini", v: 2, kind: "work", par: 5 })).json();
    expect([ra.item.key, rb.item.key].sort()).toEqual([`chat:${ta.id}`, `chat:${tb.id}`].sort());
    await callTool(ra.token, "list_work", {}); await callTool(rb.token, "list_work", {});   // obie wiadomości wzięte
    expect((await repo.listUnseenChat(owner)).length).toBe(0);
    await patch(ra.run.id, { outcome: "error", note: "x" });   // bieg A się nie udał: wraca tylko wiadomość A
    const back = await repo.listUnseenChat(owner);
    expect(back.map((m) => m.taskId)).toEqual([ra.item.taskId]);
    await patch(rb.run.id, { outcome: "done" });
  });

  it("pytanie przy kroku wstrzymuje tylko ten krok; pytanie do całego zadania całe zadanie", async () => {
    await clean();
    const { workSummary } = await import("@/lib/agent/work");
    const t = await repo.createTask(owner, { title: "Z pytaniem", steps: [{ title: "Krok z pytaniem", tool: "gmail" }, { title: "Krok obok", tool: "gmail" }] });
    const [a, b] = t.steps;
    await repo.askQuestion(owner, { taskId: t.id, stepId: a.id, text: "Który?", options: [], recommended: null, why: null });
    let keys = ((await workSummary(owner, { peek: true, audience: "work" })).items ?? []).map((x) => x.key);
    expect(keys).toContain(`step:${b.id}`); expect(keys).not.toContain(`step:${a.id}`);
    await repo.askQuestion(owner, { taskId: t.id, stepId: null, text: "Całe zadanie?", options: [], recommended: null, why: null });
    keys = ((await workSummary(owner, { peek: true, audience: "work" })).items ?? []).map((x) => x.key);
    expect(keys).not.toContain(`step:${b.id}`);
  });
});
