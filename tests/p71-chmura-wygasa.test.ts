// Paczka 71: krok wzięty przez sesję w chmurze, która się urwała, nie wisi bez końca z „Claude w chmurze pracuje”.
// Każde wywołanie narzędzia przy kroku daje znak życia (cloud.seenAt); bez znaku przez CLOUD_STALE_MIN krok wraca do zrobienia z linią w rozmowie.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/session", async (orig) => ({ ...(await orig<typeof import("@/lib/session")>()), requireOwner: async () => (await import("@/lib/repo")).ensureOwner() }));

describe.skipIf(!process.env.TEST_DATABASE_URL)("urwana sesja w chmurze zwalnia krok", async () => {
  const repo = await import("@/lib/repo");
  const { sql } = await import("@/lib/db");
  const mcp = await import("@/app/api/mcp/route");
  const work = await import("@/app/api/bridge/work/route");
  const actions = await import("@/app/actions");
  const { CLOUD_STALE_MIN } = await import("@/lib/bridge");
  let owner = "", client = "", bridge = "";
  const call = async (t: string, name: string, args: Record<string, unknown>) => {
    const r = await mcp.POST(new Request("http://x/api/mcp", { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
    const msgs = (await r.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    const m = msgs.find((x) => x.id === 1);
    return ((m?.result?.content ?? []) as { text?: string }[]).map((c) => c.text ?? "").join("\n");
  };
  const stepNow = async (taskId: string, id: string) => (await repo.getTask(owner, taskId))!.steps.find((x) => x.id === id)!;
  const age = (id: string, min: number) => sql()`update steps set cloud = cloud || jsonb_build_object('takenAt', now() - make_interval(mins => ${min}), 'seenAt', now() - make_interval(mins => ${min})) where id = ${id}`;

  beforeAll(async () => {
    owner = (await repo.ensureOwner()).id;
    await sql()`delete from tasks where owner_id = ${owner}`;
    await sql()`delete from api_tokens where owner_id = ${owner}`;
    await sql()`delete from chat_messages where owner_id = ${owner}`;
    client = await repo.createApiToken(owner, "Claude", "client");
    bridge = await repo.createApiToken(owner, "mini", "bridge");
  });
  afterAll(async () => { await sql().end({ timeout: 2 }); });

  it("znak życia odświeża krok; po ciszy krok wraca do zrobienia z linią w rozmowie i można go zlecić znowu", async () => {
    const t = await repo.createTask(owner, { title: "Paczka", steps: [{ title: "Wdróż na produkcję", tool: "manual" }] });
    const s = t.steps[0];
    await actions.runInCloud(t.id, s.id);
    expect(await call(client, "take_cloud_step", { stepId: s.id })).toContain("Krok w toku");
    // świeży krok nie wygasa
    expect(await repo.expireCloudSteps(owner, CLOUD_STALE_MIN)).toBe(0);
    // stary, ale sesja właśnie się odezwała: zostaje w toku
    await age(s.id, CLOUD_STALE_MIN + 30);
    await call(client, "set_blocks", { stepId: s.id, blocks: [] });
    expect(await repo.expireCloudSteps(owner, CLOUD_STALE_MIN)).toBe(0);
    expect((await stepNow(t.id, s.id)).status).toBe("handoff");
    // cisza ponad próg: przy następnym pytaniu mostka krok wraca do zrobienia
    await age(s.id, CLOUD_STALE_MIN + 30);
    await work.GET(new Request("http://x/api/bridge/work?v=2&host=mini", { headers: { Authorization: `Bearer ${bridge}` } }));
    const back = await stepNow(t.id, s.id);
    expect(back.status).toBe("todo");
    expect(back.cloud).toBeNull();
    expect(back.handoffAt).toBeNull();
    const chat = await repo.listChat(owner, t.id, 5);
    expect(chat.at(-1)?.text).toContain("przestał się odzywać");
    // „Uruchom w chmurze” działa znowu
    await actions.runInCloud(t.id, s.id);
    expect((await stepNow(t.id, s.id)).cloud?.state).toBe("queued");
  });
});
