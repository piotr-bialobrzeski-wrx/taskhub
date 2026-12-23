// Warstwa danych: proste funkcje na SQL. Bez ORM, żeby schemat był czytelny i łatwy do backupu.
import { randomUUID } from "node:crypto";
import { createHash, randomBytes } from "node:crypto";
import { sql } from "./db";
import { type Company, type Connection, Blocks, type Block, type Fact, type Project, type Question, type Rule, type Step, type Task, type TimeSample, agentKey, appOfLabel, isOwnerStep, normalizeTool, toolLabel } from "./schema";
import { agentMinOf, elapsedSec, Q, roundQ, spentMin } from "./time";
import { isHttpUrl, sanitizeBlocks } from "./safeurl";
import { approvalSig, approvalValid, draftOf, draftsOf, isGitDraft, isSendable, shownSig, wasSent, withRows, type Draft, type SheetRows } from "./agent/approval";
import { doneChat, leaveChat, manualChat, manualOf, MANUAL_HEAD, stepKind } from "./stepcard";
import { shortTitle } from "./auto";
import { guessProject } from "./project-guess";
import { isModelName, MAX_ESCALATION, normalizeLevel } from "./agent/models";
import { nextDue, parseDueKind, parseRepeat, type DueKind, type Repeat } from "./due";
import { dayKey } from "./clock";
import { queryWords, rankHits, stem, type HistoryHit } from "./agent/history";
import { claimOfRun, conflicts, type Claim } from "./parallel";
export { approvalSig, approvalValid, draftOf, draftsOf, isSendable, optionLabel, optionsOf } from "./agent/approval";

type Row = Record<string, unknown>;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const dateStr = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

// ---------- użytkownik ----------
export async function ensureOwner(): Promise<{ id: string; email: string; name: string | null; settings: Record<string, unknown> }> {
  const email = process.env.TASKHUB_OWNER_EMAIL;
  if (!email) throw new Error("Brak TASKHUB_OWNER_EMAIL");
  const name = process.env.TASKHUB_OWNER_NAME ?? null;
  const [u] = await sql()`
    insert into users (email, name) values (${email}, ${name})
    on conflict (email) do update set name = coalesce(excluded.name, users.name)
    returning id, email, name, settings`;
  return u as { id: string; email: string; name: string | null; settings: Record<string, unknown> };
}

// ---------- tokeny MCP ----------
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
// client: konektor OAuth i automat co godzinę; bridge: aplikacja mostka na Macu; run: krótki token jednego biegu mostka (Claude Code w tym biegu)
export type TokenKind = "client" | "bridge" | "run";
// zakres tokenu biegu: work = praca bez wysyłek, send = jeden zatwierdzony szkic (stepId w zadaniu taskId)
export type RunScope = { kind: "work" | "send"; runId: string; stepId?: string | null; taskId?: string | null };
export async function createApiToken(ownerId: string, name: string, kind: Exclude<TokenKind, "run"> = "client"): Promise<string> {
  const token = "th_" + randomBytes(24).toString("base64url");
  await sql()`insert into api_tokens (owner_id, name, token_hash, kind) values (${ownerId}, ${name}, ${hashToken(token)}, ${kind})`;
  return token;
}
export type TokenAuth = { id: string; ownerId: string; kind: TokenKind; name: string; scope: RunScope | null };
// użycie tokenu mostka (także przez Claude Code, który mostek uruchomił, tokenem biegu) jest zarazem jego pulsem.
// Token biegu działa tylko do wygaśnięcia i tylko póki jego bieg jest otwarty.
export async function tokenForSecret(token: string): Promise<TokenAuth | null> {
  const [r] = await sql()`update api_tokens set last_used_at = now(), seen_at = case when kind = 'bridge' then now() else seen_at end
    where token_hash = ${hashToken(token)} and (expires_at is null or expires_at > now())
      and (kind <> 'run' or exists (select 1 from bridge_runs b where b.id::text = api_tokens.scope->>'runId' and b.ended_at is null))
    returning id, owner_id, kind, name, scope`;
  if (!r) return null;
  const kind = (r.kind as TokenKind) ?? "client";
  const scope = kind === "run" ? ((r.scope as RunScope | null) ?? null) : null;
  if (kind === "run" && !scope?.runId) return null;
  if (scope) await sql()`update api_tokens set seen_at = now(), last_used_at = now() where kind = 'bridge' and id = (select token_id from bridge_runs where id::text = ${scope.runId})`;
  return { id: r.id as string, ownerId: r.ownerId as string, kind, name: r.name as string, scope };
}
// token biegu: sekret tylko raz (w bazie skrót), wygasa po minutes; stare wygasłe tokeny biegów sprzątamy przy okazji
export async function createRunToken(ownerId: string, scope: RunScope, minutes: number): Promise<string> {
  const token = "th_" + randomBytes(24).toString("base64url");
  const s: RunScope = { kind: scope.kind, runId: scope.runId, stepId: scope.stepId ?? null, taskId: scope.taskId ?? null };
  await sql()`delete from api_tokens where owner_id = ${ownerId} and kind = 'run' and expires_at < now() - interval '1 day'`;
  await sql()`insert into api_tokens (owner_id, name, token_hash, kind, expires_at, scope)
    values (${ownerId}, ${scope.kind === "send" ? "Bieg wysyłki" : "Bieg mostka"}, ${hashToken(token)}, 'run', now() + make_interval(mins => ${Math.max(1, Math.round(minutes))}), ${sql().json(s as never)})`;
  return token;
}
// koniec biegu: jego tokeny przestają działać od razu
export async function revokeRunTokens(ownerId: string, runId: string): Promise<number> {
  const rows = await sql()`delete from api_tokens where owner_id = ${ownerId} and kind = 'run' and scope->>'runId' = ${runId} returning id`;
  return rows.length;
}
export async function ownerForToken(token: string): Promise<string | null> {
  return (await tokenForSecret(token))?.ownerId ?? null;
}

// ---------- firmy ----------
const rowToCompany = (r: Row): Company => ({ id: r.id as string, name: r.name as string, sphere: (r.sphere as Company["sphere"]) ?? "work", note: (r.note as string) ?? null, endedAt: iso(r.endedAt) });
export async function listCompanies(ownerId: string): Promise<Company[]> {
  const rows = await sql()`select * from companies where owner_id = ${ownerId} order by created_at`;
  return rows.map(rowToCompany);
}
export async function createCompany(ownerId: string, name: string, sphere: Company["sphere"] = "work", note: string | null = null): Promise<Company> {
  const [r] = await sql()`insert into companies (owner_id, name, sphere, note) values (${ownerId}, ${name.trim().slice(0, 60)}, ${sphere}, ${note}) returning *`;
  return rowToCompany(r);
}
export async function updateCompany(ownerId: string, id: string, patch: Partial<Pick<Company, "name" | "sphere" | "note" | "endedAt">>): Promise<void> {
  const p: Row = {};
  if (patch.name !== undefined) p.name = patch.name.trim().slice(0, 60);
  if (patch.sphere !== undefined) p.sphere = patch.sphere;
  if (patch.note !== undefined) p.note = patch.note;
  if (patch.endedAt !== undefined) p.ended_at = patch.endedAt;
  if (!Object.keys(p).length) return;
  await sql()`update companies set ${sql()(p)} where id = ${id} and owner_id = ${ownerId}`;
}
// projekty zostają (tracą firmę), zasady o zakresie „firma” znikają razem z nią, pochodzenie zasad pustoszeje
export async function deleteCompany(ownerId: string, id: string): Promise<void> { await sql()`delete from companies where id = ${id} and owner_id = ${ownerId}`; rulesMem.delete(ownerId); }
export async function findCompanyByName(ownerId: string, name: string): Promise<Company | null> {
  const [r] = await sql()`select * from companies where owner_id = ${ownerId} and lower(name) = lower(${name.trim()}) limit 1`;
  return r ? rowToCompany(r) : null;
}

// ---------- projekty ----------
const rowToProject = (r: Row): Project => ({ id: r.id as string, name: r.name as string, color: Number(r.color), weight: Number(r.weight), language: r.language as string, companyId: (r.companyId as string) ?? null });
export async function listProjects(ownerId: string): Promise<Project[]> {
  const rows = await sql()`select * from projects where owner_id = ${ownerId} and archived_at is null order by created_at`;
  return rows.map(rowToProject);
}
export async function createProject(ownerId: string, name: string, weight = 3, companyId: string | null = null): Promise<Project> {
  const [{ n }] = await sql()`select count(*)::int as n from projects where owner_id = ${ownerId}`;
  const [r] = await sql()`insert into projects (owner_id, name, color, weight, company_id) values (${ownerId}, ${name.slice(0, 60)}, ${Number(n) % 8}, ${weight}, ${companyId}) returning *`;
  return rowToProject(r);
}
export async function updateProject(ownerId: string, id: string, patch: Partial<Pick<Project, "name" | "weight" | "language" | "color" | "companyId">>): Promise<void> {
  const p: Row = {};
  if (patch.name !== undefined) p.name = patch.name.slice(0, 60);
  if (patch.weight !== undefined) p.weight = patch.weight;
  if (patch.language !== undefined) p.language = patch.language;
  if (patch.color !== undefined) p.color = patch.color;
  if (patch.companyId !== undefined) p.company_id = patch.companyId;
  if (!Object.keys(p).length) return;
  const [cur] = patch.companyId !== undefined ? await sql()`select company_id from projects where id = ${id} and owner_id = ${ownerId}` : [];
  await sql()`update projects set ${sql()(p)} where id = ${id} and owner_id = ${ownerId}`;
  if (cur && ((cur.companyId as string) ?? null) !== (patch.companyId ?? null)) {
    await dropRoutedApprovals(ownerId, await sql()`select s.id, s.title from steps s join tasks t on t.id = s.task_id
      where t.project_id = ${id} and t.owner_id = ${ownerId} and s.approved_at is not null and s.send_started_at is null and s.status <> 'done' and s.connection_id is null`);
  }
}
export async function deleteProject(ownerId: string, id: string): Promise<void> {
  // zadania zostają, tracą tylko etykietę
  await sql()`delete from projects where id = ${id} and owner_id = ${ownerId}`;
  rulesMem.delete(ownerId);   // zasady projektu znikają razem z nim
}
export async function findProjectByName(ownerId: string, name: string): Promise<Project | null> {
  const [r] = await sql()`select * from projects where owner_id = ${ownerId} and archived_at is null and lower(name) = lower(${name.trim()}) limit 1`;
  return r ? rowToProject(r) : null;
}

// ---------- połączenia ----------
// Rura, nie klucz: rejestr mówi, do czego agent ma dostęp i przez co; żadnych sekretów cudzych usług.
const rowToConnection = (r: Row): Connection => ({
  id: r.id as string, app: r.app as string, label: r.label as string, account: (r.account as string) ?? null, companyId: (r.companyId as string) ?? null,
  sphere: (r.sphere as Connection["sphere"]) ?? "work", provider: (r.provider as Connection["provider"]) ?? "claude", kind: (r.kind as Connection["kind"]) ?? "mcp",
  state: (r.state as Connection["state"]) ?? "active", source: (r.source as Connection["source"]) ?? "manual", host: (r.host as string) ?? null, url: (r.url as string) ?? null,
  meta: (r.meta as Record<string, unknown>) ?? {}, seenAt: iso(r.seenAt),
});
export async function listConnections(ownerId: string): Promise<Connection[]> {
  const rows = await sql()`select * from connections where owner_id = ${ownerId} order by (state = 'active') desc, app, label`;
  return rows.map(rowToConnection);
}
export type ConnectionInput = { app?: string; label: string; account?: string | null; companyId?: string | null; sphere?: Connection["sphere"]; provider?: Connection["provider"]; kind?: Connection["kind"]; state?: Connection["state"]; url?: string | null; meta?: Record<string, unknown> };
export async function createConnection(ownerId: string, input: ConnectionInput): Promise<Connection> {
  const label = input.label.trim().slice(0, 80);
  const [r] = await sql()`insert into connections (owner_id, app, label, account, company_id, sphere, provider, kind, state, source, url, meta)
    values (${ownerId}, ${(input.app ?? appOfLabel(label)).slice(0, 30)}, ${label}, ${input.account?.trim().slice(0, 120) || null}, ${input.companyId ?? null}, ${input.sphere ?? (input.companyId ? "work" : "private")},
      ${input.provider ?? "claude"}, ${input.kind ?? "mcp"}, ${input.state ?? "active"}, 'manual', ${input.url?.trim().slice(0, 500) || null}, ${sql().json((input.meta ?? {}) as never)}) returning *`;
  return rowToConnection(r);
}
export async function updateConnection(ownerId: string, id: string, patch: Partial<ConnectionInput>): Promise<void> {
  const p: Row = {};
  if (patch.app !== undefined) p.app = patch.app.slice(0, 30);
  if (patch.label !== undefined) p.label = patch.label.trim().slice(0, 80);
  if (patch.account !== undefined) p.account = patch.account?.trim().slice(0, 120) || null;
  if (patch.companyId !== undefined) p.company_id = patch.companyId;
  if (patch.sphere !== undefined) p.sphere = patch.sphere;
  if (patch.provider !== undefined) p.provider = patch.provider;
  if (patch.kind !== undefined) p.kind = patch.kind;
  if (patch.state !== undefined) p.state = patch.state;
  if (patch.url !== undefined) p.url = patch.url?.trim().slice(0, 500) || null;
  if (patch.meta !== undefined) p.meta = sql().json(patch.meta as never);
  if (!Object.keys(p).length) return;
  p.updated_at = new Date();
  await sql()`update connections set ${sql()(p)} where id = ${id} and owner_id = ${ownerId}`;
}
export async function deleteConnection(ownerId: string, id: string): Promise<void> { await sql()`delete from connections where id = ${id} and owner_id = ${ownerId}`; }
// połączenie po id albo nazwie (bez wielkości liter); nazwa niejednoznaczna → pierwsze działające
export async function findConnection(ownerId: string, ref: string): Promise<Connection | null> {
  const q = ref.trim();
  if (!q) return null;
  const rows = await sql()`select * from connections where owner_id = ${ownerId} and (id::text = ${q} or lower(label) = lower(${q}) or (lower(app) = lower(${q}) and state = 'active')) order by (id::text = ${q}) desc, (lower(label) = lower(${q})) desc, (state = 'active') desc limit 1`;
  return rows[0] ? rowToConnection(rows[0]) : null;
}
// zgłoszenie mostka: lista serwerów MCP, które widzi Claude Code na tym komputerze. Wpisy tego komputera, których nie ma na liście, gasną (off);
// serwer bez połączenia = wygasły; nowe wpisy dostają sferę i firmę z istniejącego wpisu o tej samej nazwie (ręcznie przypisanych nie nadpisujemy).
// Konektory z konta Claude Claude Code wypisuje jako „claude.ai Gmail”; firma z nazwy: „slack-pirxey” należy do firmy, której nazwa ma słowo „Pirxey”.
export type BridgeServer = { name: string; url?: string | null; command?: string | null; transport?: string | null; ok: boolean; status?: string | null };
const CLAUDE_AI = /^claude\.ai\s+/i;
// Claude Code pisze „✔ Connected” (starsza aplikacja na Macu znała tylko ✓), więc stan czytamy też z napisu
export const bridgeServerOk = (s: BridgeServer) => s.ok || /^[^a-z]*connected\b/i.test(s.status?.trim() ?? "");
export const companyOfLabel = (label: string, companies: Company[]): Company | null => {
  const l = label.toLowerCase();
  return companies.find((c) => !c.endedAt && c.name.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((w) => w.length >= 4 && l.includes(w))) ?? null;
};
export async function upsertBridgeConnections(ownerId: string, host: string, servers: BridgeServer[]): Promise<{ added: number; updated: number; off: number }> {
  const h = host.trim().slice(0, 80) || "komputer";
  // konektory z konta Claude najpierw: przy dwóch serwerach o tej samej nazwie (np. „claude.ai ClickUp” i „clickup” z folderu z narzędziami)
  // zwykła nazwa zostaje przy konektorze z Claude, a serwer z folderu dostaje dopisek, zamiast nadpisywać jego wpis
  const keep = servers.filter((s) => s.name && !/^task[-_ ]?hub$/i.test(s.name.trim().replace(CLAUDE_AI, "")))
    .sort((a, b) => Number(CLAUDE_AI.test(b.name.trim())) - Number(CLAUDE_AI.test(a.name.trim())));
  const existing = (await sql()`select * from connections where owner_id = ${ownerId} and source = 'bridge' and host = ${h}`).map(rowToConnection);
  const all = (await sql()`select * from connections where owner_id = ${ownerId}`).map(rowToConnection);
  const companies = await listCompanies(ownerId);
  const used = new Set<string>(), taken = new Set<string>();
  let added = 0, updated = 0;
  for (const srv of keep) {
    const server = srv.name.trim().slice(0, 80), base = server.replace(CLAUDE_AI, "");
    const provider: Connection["provider"] = CLAUDE_AI.test(server) ? "claude" : "claude-code";
    // stan „unknown”: mostek jeszcze nie sprawdził serwera z folderu (zgłoszenie tuż po starcie), więc nie gasimy działającego wpisu
    const unknown = !srv.ok && /^unknown$/i.test(srv.status?.trim() ?? "");
    const fresh: Connection["state"] = bridgeServerOk(srv) ? "active" : "expired";
    const named = companyOfLabel(base, companies);
    const url = (srv.url ?? srv.command ?? null)?.trim().slice(0, 500) || null;
    const meta = { server, transport: srv.transport ?? null, status: srv.status ?? null };
    // dopasowanie po nazwie serwera zapamiętanej w meta (etykietę Piotr może zmienić); konektor z Claude odzyskuje też swój wpis po etykiecie,
    // gdy serwer z folderu o tej samej nazwie go przejął (0.1.17 tuż po starcie)
    const mine = existing.find((c) => !used.has(c.id) && String(c.meta.server ?? c.label).toLowerCase() === server.toLowerCase())
      ?? (provider === "claude" ? existing.find((c) => !used.has(c.id) && c.provider === "claude" && c.label.toLowerCase() === base.toLowerCase()) : undefined);
    if (mine) {
      used.add(mine.id); taken.add(mine.label.toLowerCase());
      const state = unknown ? mine.state === "off" ? "expired" : mine.state : fresh;
      // wpis bez firmy dostaje firmę z nazwy; firmy wybranej ręcznie nie ruszamy
      const fill = !mine.companyId && named ? named : null;
      await sql()`update connections set state = ${state}, provider = ${provider}, url = ${url}, meta = meta || ${sql().json(meta as never)},
        company_id = coalesce(company_id, ${fill?.id ?? null}), sphere = ${fill ? fill.sphere : mine.sphere}, seen_at = now(), updated_at = now() where id = ${mine.id}`;
      updated++;
    } else {
      // etykieta zajęta przez inny serwer tego komputera → dopisek, żeby wpisy się nie nadpisywały
      const clash = (l: string) => taken.has(l.toLowerCase()) || existing.some((c) => !used.has(c.id) && c.label.toLowerCase() === l.toLowerCase());
      const label = clash(base) ? `${base} (${provider === "claude" ? "Claude" : "Claude Code"})` : base;
      taken.add(label.toLowerCase());
      // ten sam konektor znany skądinąd (ręczny wpis o tej nazwie albo inny komputer) podpowiada konto, firmę i sferę; sama aplikacja to za mało (Gmail firmowy i prywatny)
      const twin = all.find((c) => c.label.toLowerCase() === base.toLowerCase() || String(c.meta.server ?? "").toLowerCase() === base.toLowerCase());
      const state = unknown ? "expired" : fresh;
      const [row] = await sql()`insert into connections (owner_id, app, label, account, company_id, sphere, provider, kind, state, source, host, url, meta, seen_at)
        values (${ownerId}, ${appOfLabel(base)}, ${label}, ${twin?.account ?? null}, ${twin?.companyId ?? named?.id ?? null}, ${twin?.sphere ?? named?.sphere ?? "work"}, ${provider}, 'mcp', ${state}, 'bridge', ${h}, ${url}, ${sql().json(meta as never)}, now())
        on conflict (owner_id, host, lower(label)) where source = 'bridge' do update set state = excluded.state, url = excluded.url, meta = connections.meta || excluded.meta, seen_at = now(), updated_at = now()
        returning id`;
      if (row) used.add(row.id as string);
      added++;
    }
  }
  const gone = existing.filter((c) => !used.has(c.id) && c.state !== "off");
  if (gone.length) await sql()`update connections set state = 'off', updated_at = now() where id in ${sql()(gone.map((c) => c.id))}`;
  return { added, updated, off: gone.length };
}

// ---------- zadania ----------
function rowToStep(r: Row, deps: string[]): Step {
  const blocks = r.blocks ? Blocks.safeParse(r.blocks) : null;
  return {
    id: r.id as string, taskId: r.taskId as string, position: Number(r.position), title: r.title as string, detail: (r.detail as string) ?? "",
    tool: r.tool as string, status: r.status as Step["status"], prevStatus: (r.prevStatus as string) ?? null, needsApproval: !!r.needsApproval,
    estMin: Number(r.estMin), spentSec: Number(r.spentSec), spentManual: !!r.spentManual, link: (r.link as string) ?? null,
    handoffAt: iso(r.handoffAt), doneAt: iso(r.doneAt), report: (r.report as string) ?? null, output: (r.output as string) ?? "",
    review: (r.review as Record<string, unknown>) ?? null, blocks: blocks && blocks.success ? blocks.data : null, blocksAt: iso(r.blocksAt), hasPrevBlocks: r.hasPrevBlocks != null ? !!r.hasPrevBlocks : r.blocksPrev != null, logged: !!r.logged,
    pos: (r.pos as { x: number; y: number }) ?? null, dependsOn: deps, attachmentIds: r.attachmentIds == null ? null : uuidArray(r.attachmentIds), connectionId: (r.connectionId as string) ?? null, filePath: (r.filePath as string) ?? null,
    approvedAt: iso(r.approvedAt), approvedSig: (r.approvedSig as string) ?? null, sendStartedAt: iso(r.sendStartedAt), approval: (r.approval as Step["approval"]) ?? null,
    agentSec: Number(r.agentSec ?? 0), agentStartedAt: iso(r.agentStartedAt), doneBy: (r.doneBy as "owner" | "agent") ?? null,
    agentAt: iso(r.agentAt), openedAt: iso(r.openedAt),
    workLevel: (r.workLevel as string) ?? null, modelPick: (r.modelPick as string) ?? null, escalation: Number(r.escalation ?? 0),
    lastRun: (r.lastRun as Step["lastRun"]) ?? null, cloud: (r.cloud as Step["cloud"]) ?? null, waitFor: (r.waitFor as string) ?? null,
    leftAt: iso(r.leftAt), need: (r.need as Step["need"]) ?? null,
    agent: agentKey(r.agent), checkBy: agentKey(r.checkBy), check: (r.check as Step["check"]) ?? null,
    due: dateStr(r.due), dueKind: parseDueKind(r.dueKind), repeat: parseRepeat(r.repeat),
  };
}
function rowToTask(r: Row, steps: Step[], deps: string[]): Task {
  return {
    id: r.id as string, ownerId: r.ownerId as string, projectId: (r.projectId as string) ?? null, title: r.title as string, titleOriginal: (r.titleOriginal as string) ?? null, summary: (r.summary as string) ?? "",
    source: (r.source as string) ?? "", level: Number(r.level), due: dateStr(r.due), dueKind: parseDueKind(r.dueKind), repeat: parseRepeat(r.repeat), doneAt: iso(r.doneAt), deletedAt: iso(r.deletedAt),
    noteText: (r.noteText as string) ?? null, noteSummary: (r.noteSummary as string) ?? null, noteAt: iso(r.noteAt),
    pos: (r.pos as { x: number; y: number }) ?? null, lane: (r.lane as string) ?? null, agent: agentKey(r.agent), createdAt: iso(r.createdAt) as string, dependsOn: deps, steps,
  };
}
// kolumny do odczytu zadań i kroków: bez `search` (tsvector, sam tekst drugi raz) i bez `blocks_prev` (cała poprzednia kartka, tylko do „Cofnij”),
// bo listy zadań czyta się bardzo często (mostek, puls strony, konektor), a każdy bajt z bazy liczy się do transferu Supabase.
// Nowa kolumna potrzebna w rowToTask / rowToStep musi trafić też tutaj.
const TASK_COLS = ["id", "owner_id", "project_id", "title", "title_original", "summary", "source", "level", "due", "due_kind", "repeat", "done_at", "deleted_at", "note_text", "note_summary", "note_at", "pos", "lane", "agent", "created_at"];
const STEP_COLS = ["id", "task_id", "position", "title", "detail", "tool", "status", "prev_status", "needs_approval", "est_min", "spent_sec", "spent_manual", "spent_at", "link", "handoff_at", "done_at",
  "report", "output", "review", "blocks", "blocks_at", "logged", "pos", "connection_id", "file_path", "approved_at", "approved_sig", "send_started_at", "agent_sec", "agent_started_at", "done_by",
  "agent_at", "opened_at", "work_level", "model_pick", "escalation", "last_run", "cloud", "wait_for", "left_at", "approval", "need", "attachment_ids", "due", "due_kind", "repeat", "agent", "check_by", "check"];
const taskCols = () => sql()(TASK_COLS);

// kroki zamkniętych zadań (zrobione albo w koszu) to ~80% wagi kroków, a na liście potrzeba z nich tylko tytułu i stanu:
// czytamy je bez treści kartki (blocks, output, report, review); pełną treść dociąga getTask, gdy ktoś otworzy takie zadanie
const STEP_HEAVY = new Set(["report", "output", "review", "blocks"]);
const STEP_LITE_COLS = STEP_COLS.filter((c) => !STEP_HEAVY.has(c));
async function hydrate(rows: Row[], lite: Set<string> = new Set()): Promise<Task[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id as string);
  const fullIds = ids.filter((x) => !lite.has(x)), liteIds = ids.filter((x) => lite.has(x));
  const stepsOf = (cols: string[], of: string[]) => of.length ? sql()`select ${sql()(cols)}, (blocks_prev is not null) as has_prev_blocks from steps where task_id in ${sql()(of)} order by task_id, position, created_at` : Promise.resolve([] as Row[]);
  const [fullRows, liteRows, sdeps, tdeps] = await Promise.all([
    stepsOf(STEP_COLS, fullIds), stepsOf(STEP_LITE_COLS, liteIds),
    sql()`select sd.* from step_dependencies sd join steps s on s.id = sd.step_id where s.task_id in ${sql()(ids)}`,
    sql()`select * from task_dependencies where task_id in ${sql()(ids)}`,
  ]);
  const stepRows = [...fullRows, ...liteRows];
  const sdep = new Map<string, string[]>(); sdeps.forEach((d) => sdep.set(d.stepId as string, [...(sdep.get(d.stepId as string) ?? []), d.dependsOnId as string]));
  const tdep = new Map<string, string[]>(); tdeps.forEach((d) => tdep.set(d.taskId as string, [...(tdep.get(d.taskId as string) ?? []), d.dependsOnId as string]));
  const byTask = new Map<string, Step[]>();
  stepRows.forEach((s) => { const st = rowToStep(s, sdep.get(s.id as string) ?? []); byTask.set(st.taskId, [...(byTask.get(st.taskId) ?? []), st]); });
  return rows.map((r) => rowToTask(r, byTask.get(r.id as string) ?? [], tdep.get(r.id as string) ?? []));
}
// Pamięć zadań w instancji serwera (transfer z Supabase): pełne zadania z krokami trzymamy tu, a z bazy przy każdym czytaniu bierzemy
// tylko odcisk każdego zadania (xmin wiersza zadania, jego kroków i strzałek; zmienia się przy każdej zmianie wiersza). Pełną treść
// pobieramy wyłącznie dla zadań, których odcisk się zmienił. Wołający dostaje kopie, więc nie zepsuje pamięci, zmieniając wynik.
type TaskSnap = { fp: string; task: Task; lite: boolean };
const taskMem = new Map<string, Map<string, TaskSnap>>();
const TASK_FP = (ownerId: string, id: string | null) => sql()`select t.id, t.deleted_at, (t.done_at is not null or t.deleted_at is not null) as closed, md5(concat_ws('|', t.xmin::text,
    (select string_agg(s.id::text || ':' || s.xmin::text, ',' order by s.id) from steps s where s.task_id = t.id),
    (select string_agg(sd.step_id::text || '>' || sd.depends_on_id::text, ',' order by sd.step_id, sd.depends_on_id) from step_dependencies sd join steps s on s.id = sd.step_id where s.task_id = t.id),
    (select string_agg(td.depends_on_id::text, ',' order by td.depends_on_id) from task_dependencies td where td.task_id = t.id))) as fp
  from tasks t where t.owner_id = ${ownerId} ${id ? sql()`and t.id = ${id}` : sql()``} order by t.created_at, t.id`;

// full: id zadania, które ma przyjść w całości także z listy (strona zadania, get_task, rozmowa w zadaniu)
async function memTasks(ownerId: string, id: string | null = null, full: string | null = id): Promise<{ task: Task; deletedAt: string | null }[]> {
  const fps = await TASK_FP(ownerId, id);
  let mem = taskMem.get(ownerId);
  if (!mem) { mem = new Map(); taskMem.set(ownerId, mem); }
  // jedno zadanie (getTask) zawsze w pełni; na liście zamknięte zadania wystarczą lekkie
  const stale = fps.filter((r) => { const m = mem!.get(r.id as string); return m?.fp !== r.fp || (r.id === full && !!m?.lite); });
  if (stale.length) {
    const fpOf = new Map(stale.map((r) => [r.id as string, r.fp as string]));
    const lite = new Set(stale.filter((r) => r.closed && r.id !== full).map((r) => r.id as string));
    const fresh = await hydrate(await sql()`select ${taskCols()} from tasks where owner_id = ${ownerId} and id in ${sql()([...fpOf.keys()])}`, lite);
    for (const t of fresh) mem.set(t.id, { fp: fpOf.get(t.id)!, task: t, lite: lite.has(t.id) });
  }
  if (!id) { const live = new Set(fps.map((r) => r.id as string)); for (const k of [...mem.keys()]) if (!live.has(k)) mem.delete(k); }
  return fps.flatMap((r) => { const m = mem!.get(r.id as string); return m ? [{ task: structuredClone(m.task), deletedAt: iso(r.deletedAt) }] : []; });
}
export async function listTasks(ownerId: string, opts: { trash?: boolean; all?: boolean; full?: string | null } = {}): Promise<Task[]> {
  const all = await memTasks(ownerId, null, opts.full ?? null);
  if (opts.all) return all.map((x) => x.task);
  if (opts.trash) return all.filter((x) => x.deletedAt).sort((a, b) => b.deletedAt!.localeCompare(a.deletedAt!)).map((x) => x.task);
  return all.filter((x) => !x.deletedAt).map((x) => x.task);
}
export async function getTask(ownerId: string, id: string): Promise<Task | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return (await memTasks(ownerId, id))[0]?.task ?? null;
}
export type NewStep = { title: string; detail?: string; tool?: string; needsApproval?: boolean; estMin?: number; link?: string; dependsOn?: string[] /* indeksy lub id */; connectionId?: string | null; workLevel?: string | null; attachmentIds?: string[] | null; agent?: string | null; checkBy?: string | null };
export type NewTask = { title: string; summary?: string; source?: string; level?: number; due?: string | null; dueKind?: DueKind; repeat?: Repeat | null; projectId?: string | null; steps?: NewStep[]; dependsOn?: string[]; agent?: string | null };

export async function createTask(ownerId: string, input: NewTask): Promise<Task> {
  // projekt z treści: gdy nikt go nie podał, a tytuł, cel albo źródło wymienia nazwę projektu, zadanie dostaje go od razu (także bez agenta, gdy mostek stoi)
  const projectId = input.projectId ?? guessProject([input.title, input.summary, input.source].filter(Boolean).join("\n"), await listProjects(ownerId))?.id ?? null;
  const [t] = await sql()`insert into tasks (owner_id, project_id, title, summary, source, level, due, due_kind, repeat, agent)
    values (${ownerId}, ${projectId}, ${input.title.slice(0, 200)}, ${input.summary ?? ""}, ${input.source ?? ""}, ${input.level ?? 3}, ${input.due ?? null}, ${input.dueKind ?? "by"}, ${input.repeat ? sql().json(input.repeat) : null}, ${agentKey(input.agent)}) returning id`;
  const id = t.id as string;
  if (input.dependsOn?.length) await sql()`insert into task_dependencies ${sql()(input.dependsOn.map((d) => ({ task_id: id, depends_on_id: d })))} on conflict do nothing`;
  if (input.steps?.length) await addSteps(id, input.steps);
  return (await getTask(ownerId, id))!;
}
// before: id kroku, przed którym nowe kroki mają wejść (np. przed publikacją): dostają jego miejsce w kolejności, dziedziczą jego pierwotne zależności
// (gdy nie podały własnych; bez kroków dopisanych przed nim wcześniej), a on zaczyna czekać na nie; kroki za nim przesuwają się dalej.
// dependsOn podane wprost (także pusta lista = krok niezależny) wygrywa z dziedziczeniem: agent wskazuje tylko prawdziwe zależności
export async function addSteps(taskId: string, steps: NewStep[], opts: { before?: string | null } = {}): Promise<Step[]> {
  const [bef] = opts.before ? await sql()`select id, position from steps where id = ${opts.before} and task_id = ${taskId}` : [];
  if (bef) await sql()`update steps set position = position + ${steps.length} where task_id = ${taskId} and position >= ${Number(bef.position)}`;
  const [{ n }] = await sql()`select coalesce(max(position), -1) + 1 as n from steps where task_id = ${taskId}`;
  let pos = bef ? Number(bef.position) : Number(n);
  const created: { id: string }[] = [];
  for (const s of steps) {
    const [r] = await sql()`insert into steps (task_id, position, title, detail, tool, needs_approval, est_min, link, connection_id, work_level, attachment_ids, agent, check_by)
      values (${taskId}, ${pos++}, ${s.title.slice(0, 200)}, ${s.detail ?? ""}, ${normalizeTool(s.tool)}, ${!!s.needsApproval && normalizeTool(s.tool) !== "file"}, ${roundQ(s.estMin ?? Q)}, ${isHttpUrl(s.link) ? s.link.trim() : null}, ${s.connectionId ?? null}, ${normalizeLevel(s.workLevel)}, ${s.attachmentIds ? pgArr(s.attachmentIds) : null}::uuid[], ${agentKey(s.agent)}, ${agentKey(s.checkBy)}) returning id`;
    created.push({ id: r.id as string });
  }
  // zależności: "n2" / indeks w tej paczce albo id istniejącego kroku
  const existing = (await sql()`select id from steps where task_id = ${taskId}`).map((r) => r.id as string);
  const links: { step_id: string; depends_on_id: string }[] = [];
  steps.forEach((s, i) => (s.dependsOn ?? []).forEach((d) => {
    const m = /^(?:n|s)?(\d+)$/.exec(String(d));
    const target = m ? created[Number(m[1]) - 1]?.id : existing.includes(String(d)) ? String(d) : undefined;
    if (target && target !== created[i].id) links.push({ step_id: created[i].id, depends_on_id: target });
  }));
  if (links.length) await sql()`insert into step_dependencies ${sql()(links)} on conflict do nothing`;
  // nowe kroki to nowa praca: zadanie, które zamknęło się samo (wszystkie dotychczasowe kroki gotowe), wraca do pracy, inaczej list_work go nie widzi
  if (created.length) await sql()`update tasks set done_at = null where id = ${taskId} and done_at is not null`;
  if (bef) {
    // dziedziczenie: nowy krok bez własnych zależności czeka na to, na co czekał krok „before”; „before” czeka na ostatnie z nowych (te, na które żaden nowy nie czeka).
    // Dziedziczy tylko zależności starsze od kroku „before” (te, które miał przed pierwszym dopisaniem): kroki dopisane przed nim wcześniej to rodzeństwo, nie poprzednicy,
    // inaczej każde kolejne dopisanie tworzy fałszywy łańcuch (12 → 13 → 14 → 15)
    const inherited = (await sql()`select d.depends_on_id from step_dependencies d join steps s on s.id = d.depends_on_id join steps b on b.id = d.step_id
      where d.step_id = ${bef.id as string} and s.created_at <= b.created_at`).map((r) => r.dependsOnId as string);
    const own = new Set(created.filter((_, i) => steps[i].dependsOn !== undefined).map((c) => c.id));
    const inh = created.filter((c) => !own.has(c.id)).flatMap((c) => inherited.map((d) => ({ step_id: c.id, depends_on_id: d })));
    const needed = new Set(links.map((l) => l.depends_on_id));
    const tails = created.filter((c) => !needed.has(c.id)).map((c) => ({ step_id: bef.id as string, depends_on_id: c.id }));
    const extra = [...inh, ...tails];
    if (extra.length) await sql()`insert into step_dependencies ${sql()(extra)} on conflict do nothing`;
  }
  const rows = await sql()`select * from steps where id in ${sql()(created.map((c) => c.id))} order by position`;
  const deps = await sql()`select * from step_dependencies where step_id in ${sql()(created.map((c) => c.id))}`;
  return rows.map((r) => rowToStep(r, deps.filter((d) => d.stepId === r.id).map((d) => d.dependsOnId as string)));
}
export type TaskPatch = Partial<{ title: string; titleOriginal: string | null; summary: string; source: string; level: number; due: string | null; dueKind: DueKind; repeat: Repeat | null; projectId: string | null; pos: { x: number; y: number } | null; lane: string | null; agent: string | null; deletedAt: string | null; noteText: string | null; noteSummary: string | null }>;
// firma zadania (przez projekt): od niej zależy konto wysyłki kroku bez wskazanego połączenia
const taskCompany = async (ownerId: string, id: string): Promise<string | null> =>
  ((await sql()`select p.company_id from tasks t left join projects p on p.id = t.project_id where t.id = ${id} and t.owner_id = ${ownerId}`)[0]?.companyId as string) ?? null;
// zatwierdzony szkic bez wskazanego połączenia wysyła konto firmy zadania: po zmianie projektu albo firmy projektu zgoda przepada
// (treść poleciałaby z konta innej firmy niż to, które Piotr widział na karcie); szkic w trakcie wysyłki zostaje
async function dropRoutedApprovals(ownerId: string, steps: Row[]): Promise<void> {
  for (const st of steps) {
    await clearApproval(ownerId, st.id as string, { note: `Zgoda na szkic „${shortTitle(st.title as string, 60)}” wygasła: zadanie zmieniło projekt albo firmę, więc wysyłka mogłaby pójść z innego konta. Sprawdź konto na karcie szkicu i zatwierdź go ponownie.` });
  }
}
export async function updateTask(ownerId: string, id: string, patch: TaskPatch): Promise<void> {
  const p: Row = {};
  if (patch.title !== undefined) p.title = patch.title.slice(0, 200);
  if (patch.titleOriginal !== undefined) p.title_original = patch.titleOriginal === null ? null : patch.titleOriginal.slice(0, 200);
  if (patch.summary !== undefined) p.summary = patch.summary;
  if (patch.source !== undefined) p.source = patch.source;
  if (patch.level !== undefined) p.level = patch.level;
  if (patch.due !== undefined) p.due = patch.due;
  if (patch.dueKind !== undefined) p.due_kind = parseDueKind(patch.dueKind);
  if (patch.repeat !== undefined) p.repeat = patch.repeat ? sql().json(patch.repeat) : null;
  if (patch.projectId !== undefined) p.project_id = patch.projectId;
  if (patch.pos !== undefined) p.pos = patch.pos === null ? null : sql().json(patch.pos);
  if (patch.lane !== undefined) p.lane = patch.lane;
  if (patch.agent !== undefined) p.agent = agentKey(patch.agent);
  if (patch.deletedAt !== undefined) p.deleted_at = patch.deletedAt;
  if (patch.noteText !== undefined) { p.note_text = patch.noteText; p.note_at = new Date(); }
  if (patch.noteSummary !== undefined) p.note_summary = patch.noteSummary;
  if (!Object.keys(p).length) return;
  const before = patch.projectId !== undefined ? await taskCompany(ownerId, id) : undefined;
  await sql()`update tasks set ${sql()(p)} where id = ${id} and owner_id = ${ownerId}`;
  if (before !== undefined && before !== (await taskCompany(ownerId, id))) {
    await dropRoutedApprovals(ownerId, await sql()`select id, title from steps where task_id = ${id} and approved_at is not null and send_started_at is null and status <> 'done' and connection_id is null`);
  }
}
export async function setTaskDependencies(id: string, dependsOn: string[]): Promise<void> {
  await sql().begin(async (tx) => {
    await tx`delete from task_dependencies where task_id = ${id}`;
    if (dependsOn.length) await tx`insert into task_dependencies ${tx(dependsOn.filter((d) => d !== id).map((d) => ({ task_id: id, depends_on_id: d })))} on conflict do nothing`;
  });
}
export async function purgeTask(ownerId: string, id: string): Promise<void> {
  await sql()`delete from tasks where id = ${id} and owner_id = ${ownerId}`;
}

export type StepPatch = Partial<{ title: string; detail: string; tool: string; status: Step["status"]; prevStatus: string | null; needsApproval: boolean; estMin: number; spentSec: number; spentManual: boolean; link: string | null; doneAt: string | null; handoffAt: string | null; report: string | null; output: string; review: Record<string, unknown> | null; blocks: Block[] | null; position: number; logged: boolean; pos: { x: number; y: number } | null; connectionId: string | null; filePath: string | null; agentSec: number; agentStartedAt: string | null; doneBy: "owner" | "agent" | null; workLevel: string | null; modelPick: string | null; attachmentIds: string[] | null; due: string | null; dueKind: DueKind; repeat: Repeat | null; agent: string | null; checkBy: string | null; check: Step["check"] }>;
const parseBlocks = (v: unknown): Block[] | null => { if (!v) return null; const p = Blocks.safeParse(v); return p.success ? p.data : null; };
const isApproved = (b: Block) => b.type === "draft" && b.status === "approved";
const demote = (blocks: Block[]) => blocks.map((b): Block => (b.type === "draft" && b.status === "approved" ? { ...b, status: "proposed" } : b));
// klocki przed zapisem: adresy tylko http(s); „zatwierdzony” zostaje tylko pierwszy szkic z ważnym podpisem Piotra (ta sama treść; przy opcjach
// wybraną poznaje podpis, nie pozycja), „wysłany” tylko przy zamknięciu kroku po wysyłce (sent) albo gdy to bez zmian szkic już wysłany; reszta to propozycja
function guardBlocks(stepId: string, cur: { blocks: Block[] | null; approvedSig: string | null } | null, next: Block[], sent: boolean): { blocks: Block[]; approved: boolean } {
  const sentSigs = new Set((cur?.blocks ?? []).filter((b): b is Draft => b.type === "draft" && b.status === "sent").map((d) => approvalSig({ id: stepId, blocks: cur?.blocks }, d)));
  let approved = false;
  const clean = sanitizeBlocks(next);
  const blocks = clean.map((b): Block => {
    if (b.type !== "draft") return b;
    if (b.status === "proposed") return b;
    const sig = approvalSig({ id: stepId, blocks: clean }, b);
    if (b.status === "approved" && !approved && !!cur?.approvedSig && sig === cur.approvedSig) { approved = true; return b; }
    if (b.status === "sent" && (sent || sentSigs.has(sig))) return b;
    return { ...b, status: "proposed" };
  });
  return { blocks, approved };
}
export async function updateStep(id: string, patch: StepPatch): Promise<void> { await writeStep(id, patch); }
// sent: zapis z completeStep (szkic zatwierdzony → wysłany); każdy inny zapis „wysłanego” szkicu to propozycja
async function writeStep(id: string, patch: StepPatch, opts: { sent?: boolean } = {}): Promise<void> {
  const p: Row = {};
  if (patch.title !== undefined) p.title = patch.title.slice(0, 200);
  if (patch.detail !== undefined) p.detail = patch.detail;
  if (patch.tool !== undefined) { p.tool = normalizeTool(patch.tool); if (p.tool === "file") p.needs_approval = false; }   // plik na Macu nigdy nie czeka na zgodę
  if (patch.status !== undefined) { p.status = patch.status; p.left_at = null; }   // nowy stan kroku: „Potrzebna pomoc” gaśnie
  if (patch.prevStatus !== undefined) p.prev_status = patch.prevStatus;
  if (patch.due !== undefined) p.due = patch.due;
  if (patch.dueKind !== undefined) p.due_kind = parseDueKind(patch.dueKind);
  if (patch.repeat !== undefined) p.repeat = patch.repeat ? sql().json(patch.repeat) : null;
  if (patch.needsApproval !== undefined) p.needs_approval = patch.needsApproval;
  if (patch.estMin !== undefined) p.est_min = roundQ(patch.estMin);
  if (patch.spentSec !== undefined) { p.spent_sec = Math.max(0, Math.round(patch.spentSec)); p.spent_at = new Date(); }
  if (patch.spentManual !== undefined) p.spent_manual = patch.spentManual;
  if (patch.agentSec !== undefined) p.agent_sec = Math.max(0, Math.round(patch.agentSec));
  if (patch.agentStartedAt !== undefined) p.agent_started_at = patch.agentStartedAt;
  if (patch.doneBy !== undefined) p.done_by = patch.doneBy;
  if (patch.link !== undefined) p.link = isHttpUrl(patch.link) ? patch.link.trim() : null;   // link kroku tylko http(s)
  if (patch.handoffAt !== undefined) p.handoff_at = patch.handoffAt;
  if (patch.doneAt !== undefined) p.done_at = patch.doneAt;
  if (patch.report !== undefined) p.report = patch.report;
  if (patch.output !== undefined) p.output = patch.output;
  if (patch.agent !== undefined) p.agent = agentKey(patch.agent);
  if (patch.checkBy !== undefined) p.check_by = agentKey(patch.checkBy);
  if (patch.check !== undefined) p.check = patch.check === null ? null : sql().json(patch.check as never);
  if (patch.review !== undefined) p.review = patch.review === null ? null : sql().json(patch.review as never);
  // zgoda Piotra trzyma się treści szkicu, stanu „czeka na wysyłkę”, narzędzia i połączenia; zmiana któregoś z nich ją kasuje
  const watch = patch.blocks !== undefined || patch.status !== undefined || patch.tool !== undefined || patch.connectionId !== undefined;
  const [cur] = watch ? await sql()`select blocks, approved_sig, status, tool, connection_id, cloud from steps where id = ${id}` : [];
  const curBlocks = cur ? parseBlocks(cur.blocks) : null;
  const approvedSig = (cur?.approvedSig as string) ?? null;
  let keep = !!approvedSig;
  let blocks: Block[] | null | undefined;
  if (patch.blocks !== undefined) {
    const g = patch.blocks === null ? { blocks: null, approved: false } : guardBlocks(id, { blocks: curBlocks, approvedSig }, patch.blocks, !!opts.sent);
    blocks = g.blocks; keep &&= g.approved;
  }
  if (patch.status !== undefined && patch.status !== "handoff") keep = false;
  // krok wraca do zrobienia (oddany, zatrzymany) albo się kończy: zlecenie do chmury gaśnie, chmura nie weźmie go drugi raz bez nowego kliknięcia
  if (patch.status !== undefined && patch.status !== "handoff" && cur?.cloud) p.cloud = null;
  if (patch.tool !== undefined && normalizeTool(patch.tool) !== cur?.tool) keep = false;
  if (patch.connectionId !== undefined && (patch.connectionId ?? null) !== ((cur?.connectionId as string) ?? null)) keep = false;
  if (approvedSig && !keep) {
    p.approved_at = null; p.approved_sig = null; p.send_started_at = null;
    // zapis zgody zostaje tylko przy zamknięciu kroku po wysyłce (completeStep); każde inne wygaśnięcie zgody kasuje też jej zapis
    if (!(opts.sent && patch.status === "done")) p.approval = null;
    if (blocks) blocks = demote(blocks);
    else if (blocks === undefined && curBlocks?.some(isApproved)) { p.blocks = sql().json(demote(curBlocks) as never); p.blocks_at = new Date(); }
    // krok czekał na wysyłkę: wraca do zatwierdzenia
    if (patch.status === undefined && cur?.status === "handoff") { p.status = "draft"; p.prev_status = null; p.handoff_at = null; }
  }
  if (blocks !== undefined) {
    // poprzednia wersja kartki zostaje do cofnięcia; zapis tej samej treści jej nie nadpisuje
    if (cur?.blocks && JSON.stringify(cur.blocks) !== JSON.stringify(blocks)) p.blocks_prev = sql().json(cur.blocks as never);
    p.blocks = blocks === null ? null : sql().json(blocks as never); p.blocks_at = blocks === null ? null : new Date();
  }
  if (patch.pos !== undefined) p.pos = patch.pos === null ? null : sql().json(patch.pos);
  if (patch.position !== undefined) p.position = patch.position;
  if (patch.logged !== undefined) p.logged = patch.logged;
  if (patch.connectionId !== undefined) p.connection_id = patch.connectionId;
  if (patch.attachmentIds !== undefined) p.attachment_ids = patch.attachmentIds ? pgArr(patch.attachmentIds) : null;   // literał tablicy (db.ts, fetch_types: false)
  if (patch.filePath !== undefined) p.file_path = patch.filePath?.trim().slice(0, 500) || null;
  if (patch.workLevel !== undefined) p.work_level = normalizeLevel(patch.workLevel);
  if (patch.modelPick !== undefined) p.model_pick = isModelName(patch.modelPick) ? patch.modelPick.trim() : null;
  if (!Object.keys(p).length) return;
  const [u] = await sql()`update steps set ${sql()(p)} where id = ${id} returning task_id`;
  // zrobiony krok może odblokować krok zlecony do chmury w rozmowie (paczka 19, punkt 2)
  if (patch.status === "done" && u) await startAutoCloud(u.taskId as string);
}
export async function setStepDependencies(id: string, dependsOn: string[]): Promise<void> {
  await sql().begin(async (tx) => {
    await tx`delete from step_dependencies where step_id = ${id}`;
    if (dependsOn.length) await tx`insert into step_dependencies ${tx(dependsOn.filter((d) => d !== id).map((d) => ({ step_id: id, depends_on_id: d })))} on conflict do nothing`;
  });
  const [r] = await sql()`select task_id from steps where id = ${id}`;
  if (r) await startAutoCloud(r.taskId as string);
}
export async function deleteStep(id: string): Promise<void> { await sql()`delete from steps where id = ${id}`; }

// krok gotowy: zapis czasu do historii (uczenie), status, raport i link. by: kto zamknął (Piotr z aplikacji, agent przez MCP albo bieg wysyłki);
// addSpentSec = czas Piotra, addAgentSec = czas Claude'a; próbka do kalibracji: czas Piotra dla jego kroku, czas Claude'a dla reszty
export async function completeStep(ownerId: string, task: Task, step: Step, opts: { report?: string; link?: string; output?: string; addSpentSec?: number; addAgentSec?: number; by?: "owner" | "agent"; chosen?: number } = {}): Promise<void> {
  const spentSec = step.spentSec + (opts.addSpentSec ?? 0);
  const agentSec = (step.agentSec ?? 0) + Math.max(0, Math.round(opts.addAgentSec ?? 0));
  const patch: StepPatch = { status: "done", prevStatus: step.status === "done" ? step.prevStatus : step.status, handoffAt: null, doneAt: new Date().toISOString(), doneBy: opts.by ?? "owner", agentStartedAt: null, agentSec };
  if ((opts.addSpentSec ?? 0) > 0) patch.spentSec = spentSec;
  if (opts.report !== undefined) { patch.report = opts.report; patch.output = opts.report; }
  if (opts.output !== undefined) patch.output = opts.output;
  if (opts.link && isHttpUrl(opts.link)) patch.link = opts.link.trim();
  // zatwierdzony szkic, który krok właśnie wysłał, zostaje w zadaniu jako zapis wysyłki. Wołający pilnują, kto może tak zamknąć krok:
  // Piotr, mostek v1 przy ważnej zgodzie, bieg wysyłki tego kroku (MCP complete_step i czat w aplikacji odmawiają pozostałym).
  // chosen: krok bez zgody (szkic zostaje w zadaniu) tak samo zapisuje opcję, którą Piotr wybrał przyciskiem (indeks wśród szkiców)
  const pick = opts.chosen != null ? draftsOf(step)[opts.chosen] : undefined;
  if (step.blocks?.some(isApproved) || pick?.status === "proposed") patch.blocks = step.blocks!.map((b) => (b.type === "draft" && (b.status === "approved" || b === pick) ? { ...b, status: "sent" as const } : b));
  const own = isOwnerStep(step);
  const sm = own ? spentMin({ spentSec }) : agentMinOf({ agentSec });
  if (sm > 0 && !step.logged) {
    await sql()`insert into time_samples (owner_id, step_id, tool, project_id, est_min, spent_min, who) values (${ownerId}, ${step.id}, ${step.tool}, ${task.projectId}, ${step.estMin}, ${sm}, ${own ? "owner" : "agent"})`;
    samplesMem.delete(ownerId);
    patch.logged = true;
  }
  await writeStep(step.id, patch, { sent: true });
  if (step.status !== "done" && step.repeat) await repeatStep(task.id, step);
  // ostatni krok gotowy: zadanie kończy się samo, chyba że jakaś wiadomość Piotra czeka jeszcze na odpowiedź agenta (zamknie je reply_chat)
  await closeIfDone(ownerId, task.id);
}
// paczka 56: czas Piotra wybrany po zamknięciu kroku („Ile czasu to zajęło?” na dole kartki). sec = null to „Pomiń”: zostaje czas zmierzony
// przez kartkę, a pytanie znika. Próbka do kalibracji tylko dla kroku Piotra: dopisana, gdy zamknięcie jej nie zapisało, albo poprawiona
export async function setOwnSpent(ownerId: string, task: Task, step: Step, sec: number | null): Promise<void> {
  const patch: StepPatch = { spentManual: true };
  if (sec != null) patch.spentSec = Math.max(0, Math.round(sec));
  const own = isOwnerStep(step), sm = spentMin({ spentSec: sec ?? step.spentSec });
  if (own && step.status === "done" && sm > 0) {
    if (step.logged) await sql()`update time_samples set spent_min = ${sm} where owner_id = ${ownerId} and step_id = ${step.id} and who = 'owner'`;
    else { await sql()`insert into time_samples (owner_id, step_id, tool, project_id, est_min, spent_min, who) values (${ownerId}, ${step.id}, ${step.tool}, ${task.projectId}, ${step.estMin}, ${sm}, 'owner')`; patch.logged = true; }
    samplesMem.delete(ownerId);
  }
  await writeStep(step.id, patch);
}
// paczka 45: krok, którego szkic już poszedł, nie wraca do zrobienia (false): karta mówiła „Już wysłano”, a kafelek „Ruszy samo”,
// a ponowne otwarcie kasowało też zapis zgody Piotra. Nowa wysyłka to nowy krok.
export async function reopenStep(ownerId: string, taskId: string, step: Step): Promise<boolean> {
  if (wasSent(step)) return false;
  const status = step.prevStatus === "handoff" ? "todo" : step.prevStatus && step.prevStatus !== "done" ? (step.prevStatus as Step["status"]) : step.output ? "draft" : "todo";
  await sql().begin(async (tx) => {
    // ponowne otwarcie nie przywraca zgody: szkic trzeba zatwierdzić od nowa
    await tx`update steps set status = ${status}, prev_status = null, logged = false, done_at = null, done_by = null, agent_started_at = null, approved_at = null, approved_sig = null, send_started_at = null, approval = null, cloud = null, left_at = null where id = ${step.id}`;
    // „Zmień odpowiedź”: pytania na kartce wracają do zadania, poprzednia odpowiedź zostaje w prev (agent widzi zmianę); cofanie kartki nie ma do czego wracać
    if (stepKind(step) === "decision") {
      // paczka 22: zgoda z tej decyzji przechodziła na kroki po niej; zlecone, a jeszcze niewzięte przez chmurę czekają znowu na nową odpowiedź
      await tx`update steps s set cloud = s.cloud || jsonb_build_object('state', 'auto') where s.task_id = ${taskId} and s.status = 'todo' and s.cloud->>'state' in ('queued', 'rung')
        and exists (select 1 from step_dependencies d where d.step_id = s.id and d.depends_on_id = ${step.id})`;
      const blocks = (step.blocks ?? []).map((b): Block => (b.type === "question" && b.answer ? { ...b, answer: undefined, prev: b.answer } : b));
      await tx`update steps set blocks = ${tx.json(sanitizeBlocks(blocks) as never)}, blocks_prev = null where id = ${step.id}`;
    }
    await tx`delete from time_samples where step_id = ${step.id}`;
    await tx`update tasks set done_at = null where id = ${taskId} and owner_id = ${ownerId}`;
  });
  samplesMem.delete(ownerId);
  return true;
}

// ---------- zgoda na szkic i wysyłka ----------
// Jedyne miejsce, które zapisuje zgodę: kliknięcie Piotra „Zatwierdź” (akcja approveStep). Treść poprawiona w tym samym kliknięciu (body) zapisuje się
// razem ze zgodą; stary szkic bez bloku (sama treść w output) dostaje blok. Szkic już wysyłany (bieg wysyłki go wziął) albo wysłany się nie zmienia.
// seen: podpis szkicu z karty, którą Piotr miał przed oczami (shownSig); inny podpis w bazie = szkic zmienił się po wyświetleniu, zgody nie ma
// option: numer opcji wśród szkiców kroku (0 = pierwsza); przy jednym szkicu zbędny, przy kilku bez poprawnego numeru zgody nie ma
export async function approveDraft(ownerId: string, stepId: string, opts: { body?: string | null; seen?: string | null; option?: number; rows?: SheetRows | null } = {}): Promise<boolean> {
  return sql().begin(async (tx) => {
    const [r] = await tx`select s.* from steps s join tasks t on t.id = s.task_id where s.id = ${stepId} and t.owner_id = ${ownerId} for update of s`;
    if (!r || r.status === "done" || r.sendStartedAt) return false;
    const step = rowToStep(r, []);
    let blocks: Block[] = [...(step.blocks ?? [])];
    const idx = blocks.map((b, k) => (b.type === "draft" ? k : -1)).filter((k) => k >= 0);
    let i = idx.length > 1 ? idx[opts.option ?? -1] ?? -1 : idx[0] ?? -1;
    if (idx.length > 1 && i < 0) return false;
    if (i >= 0 && opts.seen && shownSig(step, blocks[i] as Draft, opts.body != null, !!opts.rows) !== opts.seen) return false;
    if (opts.rows && (i < 0 || !(blocks[i] as Draft).columns?.length)) return false;   // wiersze z formularza tylko do szkicu z kolumnami
    if (i < 0) {
      const body = opts.body ?? step.output;
      if (!body?.trim()) return false;
      blocks = [...blocks.slice(0, 11), { type: "draft", target: { app: step.tool, action: "send" }, body, status: "proposed" }];
      i = blocks.length - 1;
    }
    const cur = blocks[i] as Draft;
    if (cur.status === "sent") return false;
    // inna opcja tej kartki już poszła: krok już opublikował, a ta zgoda nigdy nie byłaby ważna (draftOf woli wysłaną)
    if (blocks.some((b, k) => k !== i && b.type === "draft" && b.status === "sent")) return false;
    blocks[i] = { ...(opts.rows ? withRows(cur, opts.rows) : cur), ...(opts.body != null ? { body: opts.body } : {}), status: "approved" };
    // ostatnie kliknięcie wygrywa: opcja zatwierdzona chwilę wcześniej (drugi przycisk, zanim karta się odświeżyła, albo druga karta) wraca do
    // propozycji, żeby approved_sig zawsze był podpisem szkicu kroku (draftOf) i bieg wysyłki dostał dokładnie jeden szkic.
    // „Nieaktualny” znika z każdej opcji: Piotr widział kartkę i wybrał, a odrzuconej nikt nie szykuje od nowa
    blocks = sanitizeBlocks(blocks.map((b, k): Block => {
      if (b.type !== "draft") return b;
      const d: Draft = { ...b }; delete d.stale;
      return k !== i && d.status === "approved" ? { ...d, status: "proposed" } : d;
    }));
    // dwie opcje o tej samej treści: wybór byłby niejednoznaczny (zgoda trzyma się podpisu, nie pozycji), więc bez zgody
    const sig = approvalSig({ id: step.id, blocks }, blocks[i] as Draft);
    if (blocks.some((b, k) => k !== i && b.type === "draft" && approvalSig({ id: step.id, blocks }, b) === sig)) return false;
    // zapis zgody (paczka 22): kto, kiedy, podpis i początek zatwierdzonej treści; zostaje na karcie wysłanego kroku
    const now = new Date(), picked = blocks[i] as Draft;
    const excerpt = (picked.subject ? picked.subject + ": " : "") + (picked.body || (picked.rows ?? []).map((r) => r.join(" | ")).join("; "));
    const p: Row = {
      blocks: tx.json(blocks as never), blocks_at: now, status: "handoff", prev_status: "draft", handoff_at: now,
      approved_at: now, approved_sig: sig, send_started_at: null,
      approval: tx.json({ at: now.toISOString(), by: "owner", sig, excerpt: excerpt.replace(/\s+/g, " ").trim().slice(0, 160), source: "click" } as never),
    };
    if (r.blocks && JSON.stringify(r.blocks) !== JSON.stringify(blocks)) p.blocks_prev = tx.json(r.blocks as never);
    await tx`update steps set ${tx(p)} where id = ${stepId}`;
    return true;
  });
}
// zgoda wycofana (Zatrzymaj w biegu wysyłki, brak konektora, bieg wysyłki bez potwierdzenia): szkic wraca do propozycji, krok do zatwierdzenia.
// Zwraca true, gdy było co cofnąć; tylko wtedy dopisuje notatkę do rozmowy zadania (nic dwa razy).
export async function clearApproval(ownerId: string, stepId: string, opts: { note?: string } = {}): Promise<boolean> {
  const [r] = await sql()`select s.* from steps s join tasks t on t.id = s.task_id where s.id = ${stepId} and t.owner_id = ${ownerId}`;
  if (!r || r.status === "done") return false;
  const blocks = parseBlocks(r.blocks);
  if (!r.approvedAt && !r.approvedSig && !r.sendStartedAt && !blocks?.some(isApproved)) return false;
  const p: Row = { approved_at: null, approved_sig: null, send_started_at: null, approval: null };
  if (blocks?.some(isApproved)) { p.blocks = sql().json(demote(blocks) as never); p.blocks_at = new Date(); }
  if (r.status === "handoff") { p.status = "draft"; p.prev_status = null; p.handoff_at = null; }
  await sql()`update steps set ${sql()(p)} where id = ${stepId}`;
  if (opts.note) await addChat(ownerId, r.taskId as string, "agent", opts.note, { stepId });
  return true;
}
// notatka po biegu wysyłki, który nie potwierdził wysyłki (bez ponawiania: Piotr sprawdza i zatwierdza ponownie)
// paczka 20: z nazwą kroku, bo bez niej notatka po nieudanej wysyłce jednego kroku wyglądała jak alarm po udanej wysyłce innego
export const unconfirmedSendNote = (app: string, title?: string | null) => `Wysyłka${title ? ` „${shortTitle(title, 60)}”` : ""} nie została potwierdzona. Sprawdź w ${toolLabel(app)}, czy poszło, i zatwierdź ponownie, jeśli trzeba.`;
// paczka 47: bieg nie wywołał żadnego zapisu w aplikacji docelowej (wie to aplikacja na Macu), więc nic nie poszło; mostek próbował już sam kilka razy
export const notSentNote = (app: string, title?: string | null) => `Wysyłka${title ? ` „${shortTitle(title, 60)}”` : ""} nie ruszyła: nic nie poszło do ${toolLabel(app)}. Mostek próbował ${SEND_TRIES} razy; zatwierdź ponownie.`;
// paczka 47: bieg wysyłki bez Task Hub w biegu oddał krok (ostatnia linia „WYNIK: oddane”); to samo co leave_step w biegu wysyłki
export async function leaveSend(ownerId: string, stepId: string, reason: string): Promise<boolean> {
  const [r] = await sql()`select s.task_id, s.title, s.send_started_at from steps s join tasks t on t.id = s.task_id where s.id = ${stepId} and t.owner_id = ${ownerId} and s.status <> 'done'`;
  if (!r || !r.sendStartedAt) return false;   // zgoda nie należy już do tego biegu (Piotr zatrzymał albo zatwierdził od nowa)
  if (manualOf(reason)) return handToOwner(ownerId, stepId, reason);
  await clearApproval(ownerId, stepId);
  await addChat(ownerId, r.taskId as string, "agent", leaveChat(r.title as string, reason, false), { stepId, why: reason });
  return true;
}
// paczka 50: aplikacja nie pozwala na czynność przez API (powód „RĘCZNIE: …”): krok wraca do Piotra jako jego krok (narzędzie Ty) z instrukcją
// na górze kartki i linkiem do miejsca pracy. Szkic znika z kartki (zostaje w poprzedniej wersji kartki), bo nie ma go już komu wysłać;
// Piotr robi to sam w aplikacji i klika „Zrobione”. Zwraca false, gdy krok jest już zrobiony albo powód nie ma instrukcji
export async function handToOwner(ownerId: string, stepId: string, reason: string): Promise<boolean> {
  const m = manualOf(reason);
  if (!m) return false;
  const [r] = await sql()`select s.* from steps s join tasks t on t.id = s.task_id where s.id = ${stepId} and t.owner_id = ${ownerId} and s.status <> 'done'`;
  if (!r) return false;
  const blocks = parseBlocks(r.blocks) ?? [];
  const app = draftOf({ blocks })?.target.app ?? (r.tool as string);
  const label = app && app !== "manual" ? toolLabel(normalizeTool(app)) : null;
  await clearApproval(ownerId, stepId);
  const head: Block = { type: "text", title: MANUAL_HEAD, body: m.text };
  // paczka 70: szkic-arkusz dnia (wpisy czasu) zostaje na kartce jako szkic, bez zgody: bez niego dzień znikał z kalendarza miesiąca,
  // kafelek dziś znowu proponował „dodaj”, a agent budował dzień od nowa (pętla z 30.11). Zmiany Piotra w wierszach też by przepadły
  const daySheet = (b: Block) => b.type === "draft" && !!b.sheet?.some((c) => c.kind === "date");
  const kept = demote(blocks.filter((b) => (b.type !== "draft" || daySheet(b)) && !(b.type === "text" && b.title === MANUAL_HEAD)));   // stara instrukcja z poprzedniego oddania znika
  const next: Block[] = [head, ...kept].slice(0, 12);
  await updateStep(stepId, {
    tool: "manual", status: "todo", prevStatus: null, handoffAt: null, needsApproval: false, blocks: next,
    ...(m.link && !isHttpUrl(r.link as string | null) ? { link: m.link } : {}),
  });
  await sql()`update steps set wait_for = null, cloud = null where id = ${stepId}`;
  await addChat(ownerId, r.taskId as string, "agent", manualChat(r.title as string, label), { stepId, why: reason.trim().slice(0, 600), ...(app && app !== "manual" ? { app: normalizeTool(app) } : {}) });
  return true;
}
// bieg wysyłki bierze szkic: atomowo i najwyżej raz (tylko gdy nikt go jeszcze nie wziął, zgoda jest ważna, a kroki przed nim są zrobione)
export async function markSendStarted(ownerId: string, stepId: string): Promise<boolean> {
  return sql().begin(async (tx) => {
    const [r] = await tx`select s.* from steps s join tasks t on t.id = s.task_id where s.id = ${stepId} and t.owner_id = ${ownerId} and t.deleted_at is null for update of s`;
    if (!r || !isSendable(rowToStep(r, []))) return false;
    const [open] = await tx`select 1 from step_dependencies d join steps x on x.id = d.depends_on_id where d.step_id = ${stepId} and x.status <> 'done' limit 1`;
    if (open) return false;
    await tx`update steps set send_started_at = now() where id = ${stepId}`;
    return true;
  });
}
// wysyłka potwierdzona przez bieg wysyłki (np. commit zrobiony przez aplikację na Macu): krok zrobiony, szkic „wysłany”, krótka linia w rozmowie.
// by: agent (bieg wysyłki: czas Claude'a od wzięcia szkicu) albo owner (zgoda Piotra kończy szkic, który nigdzie nie idzie)
export async function completeSend(ownerId: string, stepId: string, sent: { summary?: string | null; link?: string | null } = {}, by: "owner" | "agent" = "agent"): Promise<boolean> {
  const [row] = await sql()`select s.task_id from steps s join tasks t on t.id = s.task_id where s.id = ${stepId} and t.owner_id = ${ownerId}`;
  const task = row ? await getTask(ownerId, row.taskId as string) : null;
  const step = task?.steps.find((s) => s.id === stepId);
  if (!task || !step || !approvalValid(step) || !step.sendStartedAt) return false;
  const link = isHttpUrl(sent.link) ? sent.link.trim() : undefined;
  await completeStep(ownerId, task, step, { report: sent.summary?.trim().slice(0, 4000) || undefined, link, by, addAgentSec: by === "agent" ? elapsedSec(step.sendStartedAt) : 0 });
  const closed = !!(await getTask(ownerId, task.id))?.doneAt;
  await addChat(ownerId, task.id, "agent", doneChat(step, closed), { stepId, link });
  return true;
}

// ---------- fakty ----------
const rowToFact = (r: Row): Fact => ({
  id: r.id as string, label: r.label as string, value: r.value as string, pinned: !!r.pinned, hidden: !!r.hidden,
  source: r.sourceApp ? { app: r.sourceApp as string, ref: (r.sourceRef as string) ?? undefined, url: (r.sourceUrl as string) ?? undefined, fetchedAt: iso(r.fetchedAt) ?? undefined } : undefined,
});
export async function listFacts(where: { stepId?: string; taskId?: string }): Promise<Fact[]> {
  const rows = where.stepId
    ? await sql()`select * from facts where step_id = ${where.stepId} order by position, created_at`
    : await sql()`select * from facts where task_id = ${where.taskId!} and step_id is null order by position, created_at`;
  return rows.map(rowToFact);
}
// agent podaje nowy zestaw faktów; przypięcia i ukrycia Piotra zostają (po etykiecie)
export async function replaceFacts(where: { stepId?: string; taskId?: string }, facts: Fact[]): Promise<void> {
  const old = await listFacts(where);
  const pref = new Map(old.map((f) => [f.label.toLowerCase(), { pinned: !!f.pinned, hidden: !!f.hidden }]));
  await sql().begin(async (tx) => {
    if (where.stepId) await tx`delete from facts where step_id = ${where.stepId}`; else await tx`delete from facts where task_id = ${where.taskId!} and step_id is null`;
    const rows = facts.slice(0, 40).map((f, i) => ({
      task_id: where.taskId ?? null, step_id: where.stepId ?? null, label: f.label.slice(0, 80), value: f.value.slice(0, 2000),
      source_app: f.source?.app ?? null, source_ref: f.source?.ref ?? null, source_url: isHttpUrl(f.source?.url) ? f.source.url.trim() : null, fetched_at: f.source?.fetchedAt ?? null,
      pinned: pref.get(f.label.toLowerCase())?.pinned ?? !!f.pinned, hidden: pref.get(f.label.toLowerCase())?.hidden ?? !!f.hidden, position: i,
    }));
    if (rows.length) await tx`insert into facts ${tx(rows)}`;
  });
}
export async function setFactPreference(id: string, pref: { pinned?: boolean; hidden?: boolean }): Promise<void> {
  const p: Row = {};
  if (pref.pinned !== undefined) p.pinned = pref.pinned;
  if (pref.hidden !== undefined) p.hidden = pref.hidden;
  if (Object.keys(p).length) await sql()`update facts set ${sql()(p)} where id = ${id}`;
}
// preferencje per aplikacja: czego Piotr nie chce widzieć, co zawsze chce (tekst dla agenta)
export async function factPreferencesText(ownerId: string): Promise<string> {
  const rows = await sql()`
    select f.source_app, f.label, bool_or(f.pinned) as pinned, bool_or(f.hidden) as hidden
    from facts f left join steps s on s.id = f.step_id left join tasks t on t.id = coalesce(f.task_id, s.task_id)
    where t.owner_id = ${ownerId} and (f.pinned or f.hidden) group by 1, 2`;
  if (!rows.length) return "";
  const by = new Map<string, { pin: string[]; hide: string[] }>();
  rows.forEach((r) => { const k = (r.sourceApp as string) ?? "ogólnie"; const e = by.get(k) ?? { pin: [], hide: [] }; if (r.pinned) e.pin.push(r.label as string); if (r.hidden) e.hide.push(r.label as string); by.set(k, e); });
  return "PREFERENCJE PÓL: " + [...by.entries()].map(([app, e]) => `${app}: ${e.pin.length ? "zawsze pokazuj " + e.pin.join(", ") : ""}${e.pin.length && e.hide.length ? "; " : ""}${e.hide.length ? "nie pokazuj " + e.hide.join(", ") : ""}`).join(" | ");
}

// ---------- migawki ----------
export async function addSnapshot(where: { stepId?: string; taskId?: string }, app: string, raw: unknown, meta: { sourceId?: string; url?: string } = {}): Promise<string> {
  const [r] = await sql()`insert into snapshots (task_id, step_id, source_app, source_id, url, raw) values (${where.taskId ?? null}, ${where.stepId ?? null}, ${app}, ${meta.sourceId ?? null}, ${meta.url ?? null}, ${sql().json(raw as never)}) returning id`;
  return r.id as string;
}
export async function latestSnapshots(where: { stepId?: string; taskId?: string }): Promise<{ app: string; url: string | null; fetchedAt: string; raw: unknown }[]> {
  const rows = where.stepId
    ? await sql()`select distinct on (source_app) source_app, url, fetched_at, raw from snapshots where step_id = ${where.stepId} order by source_app, fetched_at desc`
    : await sql()`select distinct on (source_app) source_app, url, fetched_at, raw from snapshots where task_id = ${where.taskId!} order by source_app, fetched_at desc`;
  return rows.map((r) => ({ app: r.sourceApp as string, url: (r.url as string) ?? null, fetchedAt: iso(r.fetchedAt) as string, raw: r.raw }));
}

// ---------- załączniki ----------
export type Attachment = { id: string; stepId?: string | null; kind: "image" | "file" | "link"; name: string | null; url: string | null; caption: string | null; analysis: string | null; keep: boolean; expiresAt: string | null; mime: string | null };
const rowToAttachment = (r: Row): Attachment => ({ id: r.id as string, stepId: (r.stepId as string) ?? null, kind: r.kind as Attachment["kind"], name: (r.name as string) ?? null, url: (r.url as string) ?? null, caption: (r.caption as string) ?? null, analysis: (r.analysis as string) ?? null, keep: !!r.keep, expiresAt: iso(r.expiresAt), mime: (r.mime as string) ?? null });
const ATT_COLS = ["id", "task_id", "step_id", "kind", "name", "url", "storage_path", "mime", "bytes", "caption", "analysis", "keep", "added_at", "expires_at"];   // bez `data`: listy nie ciągną plików
// załączniki kroku (paczka 27): przypisane przy rozpisaniu (attachmentIds) i zapisane wprost przy kroku (np. podgląd prototypu).
// null = krok nieprzypisany (sprzed paczki 27): wołający decyduje, czy to „wszystkie” (agent), czy „żadne” (kartka)
export function stepAttachments<A extends Attachment>(step: { id: string; attachmentIds?: string[] | null }, all: A[]): A[] | null {
  if (!step.attachmentIds) return null;
  const ids = new Set(step.attachmentIds);
  return all.filter((a) => ids.has(a.id) || a.stepId === step.id);
}
export async function listAttachments(where: { stepId?: string; taskId?: string }): Promise<Attachment[]> {
  const rows = where.stepId
    ? await sql()`select ${sql()(ATT_COLS)} from attachments where step_id = ${where.stepId} order by added_at`
    : await sql()`select ${sql()(ATT_COLS)} from attachments where task_id = ${where.taskId!} order by added_at`;
  return rows.map(rowToAttachment);
}
// plik wklejony w doku ląduje w bazie (data); adres /api/files/<id> działa po zalogowaniu, agent czyta go przez MCP get_attachment
export async function addAttachment(where: { stepId?: string; taskId?: string }, a: { id?: string; kind: Attachment["kind"]; name?: string; url?: string; storagePath?: string; mime?: string; bytes?: number; caption?: string; analysis?: string; keep?: boolean; expiresAt?: string | null; data?: Buffer }): Promise<Attachment> {
  const id = a.id ?? randomUUID();
  const url = a.url ?? (a.data ? `/api/files/${id}` : null);
  const [r] = await sql()`insert into attachments (id, task_id, step_id, kind, name, url, storage_path, mime, bytes, caption, analysis, keep, expires_at, data)
    values (${id}, ${where.taskId ?? null}, ${where.stepId ?? null}, ${a.kind}, ${a.name ?? null}, ${url}, ${a.storagePath ?? null}, ${a.mime ?? null}, ${a.bytes ?? (a.data ? a.data.length : null)}, ${a.caption ?? null}, ${a.analysis ?? null}, ${!!a.keep}, ${a.expiresAt ?? null}, ${a.data ?? null}) returning ${sql()(ATT_COLS)}`;
  return rowToAttachment(r);
}
export async function updateAttachment(ownerId: string, id: string, patch: { caption?: string; analysis?: string }): Promise<boolean> {
  const rows = await sql()`update attachments a set caption = coalesce(${patch.caption ?? null}, a.caption), analysis = coalesce(${patch.analysis ?? null}, a.analysis)
    where a.id = ${id} and ${ownerId} = coalesce((select owner_id from tasks where id = a.task_id), (select t.owner_id from steps s join tasks t on t.id = s.task_id where s.id = a.step_id)) returning a.id`;
  return rows.length > 0;
}
export type AttachmentFile = { id: string; name: string | null; mime: string | null; bytes: number | null; data: Buffer };
export async function getAttachmentFile(ownerId: string, id: string): Promise<AttachmentFile | null> {
  const [r] = await sql()`select a.id, a.name, a.mime, a.bytes, a.data from attachments a
    where a.id = ${id} and a.data is not null and ${ownerId} = coalesce((select owner_id from tasks where id = a.task_id), (select t.owner_id from steps s join tasks t on t.id = s.task_id where s.id = a.step_id))`;
  return r ? { id: r.id as string, name: (r.name as string) ?? null, mime: (r.mime as string) ?? null, bytes: r.bytes == null ? null : Number(r.bytes), data: Buffer.from(r.data as Uint8Array) } : null;
}
// miniatura grafiki do „Skąd” i galerii: z bazy idzie tylko ona (kilkadziesiąt KB zamiast pełnego pliku, transfer Supabase).
// Pierwszy podgląd robi ją z pełnego pliku i zapisuje; null = to nie grafika rastrowa albo nie dało się jej zmniejszyć (wołający oddaje plik)
export async function getAttachmentThumb(ownerId: string, id: string, make: (data: Buffer) => Promise<Buffer | null>): Promise<Buffer | null> {
  const own = sql()`${ownerId} = coalesce((select owner_id from tasks where id = a.task_id), (select t.owner_id from steps s join tasks t on t.id = s.task_id where s.id = a.step_id))`;
  const [r] = await sql()`select a.thumb, a.mime from attachments a where a.id = ${id} and a.data is not null and ${own}`;
  if (!r) return null;
  if (r.thumb) return Buffer.from(r.thumb as Uint8Array);
  if (!/^image\/(png|jpeg|webp|gif)$/.test((r.mime as string) ?? "")) return null;
  const f = await getAttachmentFile(ownerId, id);
  const t = f ? await make(f.data).catch(() => null) : null;
  if (!t) return null;
  await sql()`update attachments set thumb = ${t} where id = ${id}`;
  return t;
}
export async function countAttachments(taskIds: string[]): Promise<Record<string, number>> {
  if (!taskIds.length) return {};
  const rows = await sql()`select task_id, count(*)::int as n from attachments where task_id = any(${pgArr(taskIds)}::uuid[]) group by task_id`;
  return Object.fromEntries(rows.map((r) => [r.taskId as string, Number(r.n)]));
}

// ---------- zasady ----------
const rowToRule = (r: Row): Rule => ({ id: r.id as string, kind: ((r.kind as Rule["kind"]) ?? "rule"), scope: r.scope as Rule["scope"], companyId: (r.companyId as string) ?? null, projectId: (r.projectId as string) ?? null, tool: (r.tool as string) ?? null, originCompanyId: (r.originCompanyId as string) ?? null, title: r.title as string, body: r.body as string, trigger: (r.trigger as string) ?? null, summary: (r.summary as string) ?? null, visibility: r.visibility as Rule["visibility"] });
// zasady czyta każda strona i każdy przebieg agenta (~50 kB za każdym razem), a zmieniają się rzadko: trzymamy je w pamięci instancji
// przez RULES_MS; zapis zasady w tej instancji czyści pamięć od razu, inna instancja widzi zmianę najpóźniej po RULES_MS
const RULES_MS = 2 * 60_000;
const rulesMem = new Map<string, { at: number; rows: Rule[] }>();
export async function listRules(ownerId: string): Promise<Rule[]> {
  const hit = rulesMem.get(ownerId);
  if (hit && Date.now() - hit.at < RULES_MS) return hit.rows.map((x) => ({ ...x }));
  const rows = (await sql()`select * from rules where owner_id = ${ownerId} order by scope, position, created_at`).map(rowToRule);
  rulesMem.set(ownerId, { at: Date.now(), rows });
  return rows.map((x) => ({ ...x }));
}
// zasady pasujące do zadania: ogólne + firmy projektu + projektu + narzędzi użytych w krokach; projekt prywatny nie widzi niczego firmowego
export function rulesFor(rules: Rule[], projectId: string | null, tools: string[], companyId: string | null = null): Rule[] {
  return rules.filter((r) => r.scope === "global" || (r.scope === "company" && !!companyId && r.companyId === companyId) || (r.scope === "project" && r.projectId === projectId) || (r.scope === "tool" && r.tool && tools.includes(r.tool)));
}
// ta sama nazwa w tym samym zakresie (i dla tego samego projektu albo narzędzia) = ta sama zasada; dzięki temu ponowne wgranie nie robi duplikatów
export async function findRule(ownerId: string, w: { scope: Rule["scope"]; companyId?: string | null; projectId?: string | null; tool?: string | null; title: string }): Promise<Rule | null> {
  const rows = await sql()`select * from rules where owner_id = ${ownerId} and scope = ${w.scope} and company_id is not distinct from ${w.companyId ?? null} and project_id is not distinct from ${w.projectId ?? null} and tool is not distinct from ${w.tool ?? null} and lower(title) = lower(${w.title.trim()}) limit 1`;
  return rows.length ? rowToRule(rows[0]) : null;
}
export type RuleInput = Partial<Rule> & { title: string; body: string; scope: Rule["scope"] };
// każdy zapis zostawia migawkę w rule_versions (historia brzmienia zasady)
export async function upsertRule(ownerId: string, rule: RuleInput): Promise<Rule> {
  const kind = rule.kind ?? "rule", trigger = rule.trigger?.trim() || null, summary = rule.summary?.trim() || null, title = rule.title.trim(), body = rule.body.trim();
  const companyId = rule.scope === "company" ? rule.companyId ?? null : null, projectId = rule.scope === "project" ? rule.projectId ?? null : null, tool = rule.scope === "tool" ? rule.tool ?? null : null, origin = rule.originCompanyId ?? null;
  if (rule.id) {   // zapis bez zmian (np. ponowne wgranie tych samych zasad) nie zostawia pustej wersji w historii
    const [cur] = await sql()`select * from rules where id = ${rule.id} and owner_id = ${ownerId}`;
    if (cur && cur.kind === kind && cur.title === title && cur.body === body && cur.scope === rule.scope && (cur.companyId ?? null) === companyId && (cur.projectId ?? null) === projectId && (cur.tool ?? null) === tool && (cur.originCompanyId ?? null) === origin && (cur.trigger ?? null) === trigger && (cur.summary ?? null) === summary && cur.visibility === (rule.visibility ?? "private")) return rowToRule(cur);
  }
  const rows = rule.id
    ? await sql()`update rules set kind = ${kind}, title = ${title}, body = ${body}, scope = ${rule.scope}, company_id = ${companyId}, project_id = ${projectId}, tool = ${tool}, origin_company_id = ${origin}, trigger = ${trigger}, summary = ${summary}, visibility = ${rule.visibility ?? "private"}, updated_at = now() where id = ${rule.id} and owner_id = ${ownerId} returning *`
    : await sql()`insert into rules (owner_id, kind, scope, company_id, project_id, tool, origin_company_id, title, body, trigger, summary, visibility) values (${ownerId}, ${kind}, ${rule.scope}, ${companyId}, ${projectId}, ${tool}, ${origin}, ${title}, ${body}, ${trigger}, ${summary}, ${rule.visibility ?? "private"}) returning *`;
  const r = rows[0];
  if (!r) throw new Error("Nie ma takiej zasady.");
  rulesMem.delete(ownerId);
  await snapshotRule(ownerId, r, rule.id ? "updated" : "created");
  return rowToRule(r);
}
export async function deleteRule(ownerId: string, id: string): Promise<void> {
  const [r] = await sql()`delete from rules where id = ${id} and owner_id = ${ownerId} returning *`;
  rulesMem.delete(ownerId);
  if (r) await snapshotRule(ownerId, r, "deleted");
}
export type RuleChange = "created" | "updated" | "deleted";
export type RuleVersion = { id: string; ruleId: string; change: RuleChange; kind: Rule["kind"]; scope: Rule["scope"]; title: string; body: string; trigger: string | null; summary: string | null; changedAt: string };
async function snapshotRule(ownerId: string, r: Row, change: RuleChange): Promise<void> {
  await sql()`insert into rule_versions (rule_id, owner_id, change, kind, scope, company_id, project_id, tool, origin_company_id, title, body, trigger, summary)
    values (${r.id as string}, ${ownerId}, ${change}, ${(r.kind as string) ?? "rule"}, ${r.scope as string}, ${(r.companyId as string) ?? null}, ${(r.projectId as string) ?? null}, ${(r.tool as string) ?? null}, ${(r.originCompanyId as string) ?? null}, ${r.title as string}, ${r.body as string}, ${(r.trigger as string) ?? null}, ${(r.summary as string) ?? null})`;
}
// historia: najnowsza migawka pierwsza; bez ruleId = wszystkie zasady właściciela (strona zasad pokazuje je przy kartach)
export async function listRuleVersions(ownerId: string, ruleId?: string, limit = 500): Promise<RuleVersion[]> {
  const rows = ruleId
    ? await sql()`select * from rule_versions where owner_id = ${ownerId} and rule_id = ${ruleId} order by changed_at desc limit ${limit}`
    : await sql()`select * from rule_versions where owner_id = ${ownerId} order by changed_at desc limit ${limit}`;
  return rows.map((r) => ({ id: r.id as string, ruleId: r.ruleId as string, change: r.change as RuleChange, kind: r.kind as Rule["kind"], scope: r.scope as Rule["scope"], title: r.title as string, body: r.body as string, trigger: (r.trigger as string) ?? null, summary: (r.summary as string) ?? null, changedAt: iso(r.changedAt) as string }));
}

// ---------- czasy ----------
// próbki czasu służą tylko do kalibracji szacunków, a czytała je prawie każda strona i lista pracy (300 wierszy za każdym razem):
// trzymamy je w pamięci instancji przez SAMPLES_MS; nowa próbka z tej instancji (addSample) czyści pamięć od razu
const SAMPLES_MS = 5 * 60_000;
const samplesMem = new Map<string, { at: number; rows: TimeSample[] }>();
export async function listSamples(ownerId: string): Promise<TimeSample[]> {
  const hit = samplesMem.get(ownerId);
  if (hit && Date.now() - hit.at < SAMPLES_MS) return hit.rows.map((x) => ({ ...x }));
  const rows = await listSamplesDb(ownerId);
  samplesMem.set(ownerId, { at: Date.now(), rows });
  return rows.map((x) => ({ ...x }));
}
async function listSamplesDb(ownerId: string): Promise<TimeSample[]> {
  const rows = await sql()`select tool, project_id, est_min, spent_min, who from time_samples where owner_id = ${ownerId} order by at desc limit 300`;
  return rows.map((r) => ({ tool: r.tool as string, projectId: (r.projectId as string) ?? null, estMin: Number(r.estMin), spentMin: Number(r.spentMin), who: r.who === "agent" ? "agent" as const : "owner" as const }));
}
// czas Claude'a: start_step stawia znacznik; zamknięcie albo oddanie kroku dolicza sekundy i go kasuje
export async function markAgentStart(stepId: string): Promise<void> { await sql()`update steps set agent_started_at = now(), left_at = null where id = ${stepId}`; }
// agent oddał krok, bo nie dał rady (leave_step bez czekania): kafelek „Potrzebna pomoc”
// paczka 77: GPT oddał krok z braku konektora: krok idzie do Claude'a od razu (bez left_at, więc bez kafelka „Potrzebna pomoc” i bez czekania na Piotra)
export async function routeToClaude(stepId: string): Promise<void> { await sql()`update steps set need = ${sql().json({ kind: "claude" } as never)}, left_at = null where id = ${stepId}`; }
export async function markLeft(stepId: string, need: Step["need"] = null): Promise<void> { await sql()`update steps set left_at = now(), need = ${need ? sql().json(need as never) : null} where id = ${stepId}`; }
// ostatni sygnał Piotra w każdym zadaniu (jego wiadomość albo odpowiedź na pytanie): krok oddany z braku dostępu wraca po nim do pracy (paczka 22)
export async function lastOwnerSignals(ownerId: string): Promise<Record<string, string>> {
  const rows = await sql()`select task_id, max(at) as at from (
      select task_id, created_at as at from chat_messages where owner_id = ${ownerId} and role = 'user' and task_id is not null
      union all
      select task_id, answered_at as at from questions where owner_id = ${ownerId} and answered_at is not null and task_id is not null
    ) x group by task_id`;
  const out: Record<string, string> = {};
  for (const r of rows) { const at = iso(r.at); if (at) out[r.taskId as string] = at; }
  return out;
}
// odcisk folderów i narzędzi z Ustawień aplikacji na Macu (paczka 22), osobno dla każdego komputera; zapis tylko przy zmianie,
// at = chwila zmiany. Po niej kroki oddane z braku dostępu wracają do pracy (bridgeAccessAt)
export async function recordBridgeAccess(ownerId: string, host: string, key: string): Promise<boolean> {
  const rows = await sql()`update users set settings = jsonb_set(settings, '{bridgeAccess}', coalesce(settings->'bridgeAccess', '{}'::jsonb)
      || jsonb_build_object(${host}::text, jsonb_build_object('key', ${key}::text, 'at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))))
    where id = ${ownerId} and coalesce(settings->'bridgeAccess'->${host}->>'key', '') <> ${key} returning id`;
  return rows.length > 0;
}
export async function addAgentTime(stepId: string, sec: number): Promise<void> { await sql()`update steps set agent_sec = agent_sec + ${Math.max(0, Math.round(sec))}, agent_started_at = null where id = ${stepId}`; }
// czas Piotra z zegara karty: dolicza się tylko, póki nie wpisał czasu ręcznie (ręczna poprawka wygrywa)
export async function addOwnSec(stepId: string, sec: number): Promise<void> { await sql()`update steps set spent_sec = spent_sec + ${Math.max(0, Math.round(sec))}, spent_at = now() where id = ${stepId} and spent_manual = false`; }

// ---------- „Uruchom w chmurze” (paczka 13, punkt 3) ----------
// Piotr klika na kroku „Zleć w projekcie: …” / „Wdróż na produkcję” (tylko jego sesja w aplikacji, nigdy agent); mostek na Macu odpala zaplanowane zadanie
// w chmurze (cloudToRing → markCloudRung), a sesja w chmurze bierze krok atomowo (takeCloudStep). Oddanie, zatrzymanie albo zamknięcie kroku kasuje zlecenie (writeStep).
export type CloudItem = { step: Step; taskId: string; taskTitle: string; steps: Step[] };
export async function queueCloud(ownerId: string, stepId: string): Promise<boolean> {
  const r = await sql()`update steps s set cloud = jsonb_build_object('state', 'queued', 'at', now()), left_at = null from tasks t
    where t.id = s.task_id and t.owner_id = ${ownerId} and t.deleted_at is null and s.id = ${stepId} and s.status = 'todo' and s.cloud is null returning s.id`;
  return r.length > 0;
}
export async function cancelCloud(ownerId: string, stepId: string): Promise<boolean> {
  // wzięty przez chmurę krok zatrzymuje się jak każdy w toku („Zatrzymaj”); tu tylko zlecenie, którego chmura jeszcze nie wzięła
  const r = await sql()`update steps s set cloud = null from tasks t where t.id = s.task_id and t.owner_id = ${ownerId} and s.id = ${stepId} and s.cloud->>'state' in ('auto', 'queued', 'rung') returning s.id`;
  return r.length > 0;
}
// paczka 19, punkt 2: krok „Zleć w projekcie: …” dodany przez agenta na wyraźne polecenie Piotra w rozmowie zadania (msg = id tej wiadomości) rusza w chmurze
// bez drugiego kliknięcia: polecenie w rozmowie jest zgodą. Najpierw „auto” (czeka na swoje kroki), promoteCloud zamienia je w zwykłe zlecenie, gdy wszystkie są zrobione
// from (paczka 22): krok decyzji Piotra, z którego przeszła zgoda (odpowiedź na kartce decyzji zleca kroki, które tylko wykonują wybraną opcję)
export async function armCloud(ownerId: string, stepId: string, msgId: string, from?: string | null): Promise<boolean> {
  const r = await sql()`update steps s set cloud = jsonb_strip_nulls(jsonb_build_object('state', 'auto', 'at', now(), 'msg', ${msgId}::text, 'from', ${from ?? null}::text)), left_at = null from tasks t
    where t.id = s.task_id and t.owner_id = ${ownerId} and t.deleted_at is null and s.id = ${stepId} and s.status = 'todo' and s.cloud is null returning s.id`;
  return r.length > 0;
}
// „auto” bez niezrobionych zależności → zlecenie do chmury (mostek odpali ją jak po kliknięciu); zwraca kroki, które właśnie ruszyły
export async function promoteCloud(taskId: string): Promise<{ id: string; title: string; from: string | null; msg: string | null }[]> {
  return (await sql()`update steps s set cloud = s.cloud || jsonb_build_object('state', 'queued', 'at', now())
    where s.task_id = ${taskId} and s.status = 'todo' and s.cloud->>'state' = 'auto'
      and not exists (select 1 from step_dependencies d join steps x on x.id = d.depends_on_id where d.step_id = s.id and x.status <> 'done')
    returning s.id, s.title, s.cloud->>'from' as "from", s.cloud->>'msg' as msg`).map((r) => ({ id: r.id as string, title: r.title as string, from: (r.from as string | null) ?? null, msg: (r.msg as string | null) ?? null }));
}
// promoteCloud z linią w rozmowie zadania: Piotr widzi, że krok ruszył bez jego kliknięcia
export async function startAutoCloud(taskId: string): Promise<string[]> {
  const went = await promoteCloud(taskId);
  if (went.length) {
    const [t] = await sql()`select owner_id from tasks where id = ${taskId}`;
    const order = went.some((x) => x.from) ? (await sql()`select id, title from steps where task_id = ${taskId} order by position, created_at`).map((r) => ({ id: r.id as string, title: r.title as string })) : [];
    for (const x of went) {
      const k = x.from ? order.findIndex((o) => o.id === x.from) : -1;
      // paczka 36: zgoda z kroku Piotra (decyzja albo „Zrobione”), z rozmowy albo z samego zadania Task Hub (msg „task”: kroki w chmurze ruszają same)
      const why = k >= 0 ? `, po Twoim kroku ${String(k + 1).padStart(2, "0")} „${shortTitle(order[k].title, 50)}”` : x.msg === "task" ? "" : ", tak jak prosiłeś w rozmowie";
      if (t) await addChat(t.ownerId as string, taskId, "agent", `Zlecone do chmury: „${shortTitle(x.title, 70)}”${why}. Claude w chmurze weźmie ten krok i zamknie go z wynikiem.`, { stepId: x.id });
    }
  }
  return went.map((x) => x.id);
}
// paczka 22: odpowiedź Piotra na kartce decyzji (wiadomość „Decyzja w kroku …” albo „Zmieniam decyzję w kroku …” przy kroku decyzji) z ostatniej doby,
// najnowsza spośród kroków steps; jej id to zgoda dla kroków „Zleć w projekcie”, które tylko wykonują wybraną opcję
export async function decisionMsgIn(ownerId: string, taskId: string, stepIds: string[]): Promise<{ id: string; stepId: string } | null> {
  if (!stepIds.length) return null;
  const [r] = await sql()`select id, actions->>'stepId' as step_id from chat_messages where owner_id = ${ownerId} and task_id = ${taskId} and role = 'user'
    and actions->>'stepId' in ${sql()(stepIds)} and (text like 'Decyzja w kroku %' or text like 'Zmieniam decyzję w kroku %') and created_at > now() - interval '24 hours'
    order by created_at desc limit 1`;
  return r ? { id: r.id as string, stepId: r.stepId as string } : null;
}
// wiadomość Piotra w tym zadaniu z ostatniej doby: tylko taka może zlecić krok do chmury (agent nie zleca sam z siebie)
export async function ownerChatIn(ownerId: string, taskId: string, msgId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(msgId)) return false;
  const r = await sql()`select 1 from chat_messages where owner_id = ${ownerId} and task_id = ${taskId} and id = ${msgId} and role = 'user' and created_at > now() - interval '24 hours'`;
  return r.length > 0;
}
// kroki zlecone do chmury, jeszcze niewzięte (rung = Mac już odpalił chmurę, ale sesja jeszcze nie ruszyła)
export async function listCloud(ownerId: string): Promise<CloudItem[]> {
  const rows = await sql()`select s.task_id from steps s join tasks t on t.id = s.task_id
    where t.owner_id = ${ownerId} and t.deleted_at is null and s.status = 'todo' and s.cloud->>'state' in ('queued', 'rung') order by s.cloud->>'at'`;
  const ids = [...new Set(rows.map((r) => r.taskId as string))];
  const out: CloudItem[] = [];
  for (const id of ids) {
    const t = await getTask(ownerId, id);
    for (const st of t?.steps ?? []) if (t && st.status === "todo" && (st.cloud?.state === "queued" || st.cloud?.state === "rung")) out.push({ step: st, taskId: t.id, taskTitle: t.title, steps: t.steps });
  }
  return out.sort((a, b) => (a.step.cloud!.at < b.step.cloud!.at ? -1 : 1));
}
// ile zleceń czeka na odpalenie chmury: nowe kliknięcia i odpalone dawno, a niewzięte (np. sesja w chmurze nie ruszyła), z odstępem RING_AGAIN_MIN
export async function cloudToRing(ownerId: string, againMin: number): Promise<number> {
  const [r] = await sql()`select count(*)::int as n from steps s join tasks t on t.id = s.task_id
    where t.owner_id = ${ownerId} and t.deleted_at is null and s.status = 'todo'
      and (s.cloud->>'state' = 'queued' or (s.cloud->>'state' = 'rung' and (s.cloud->>'rungAt')::timestamptz < now() - make_interval(mins => ${againMin}))) `;
  return Number(r?.n ?? 0);
}
export async function markCloudRung(ownerId: string, againMin: number): Promise<number> {
  const r = await sql()`update steps s set cloud = s.cloud || jsonb_build_object('state', 'rung', 'rungAt', now()) from tasks t
    where t.id = s.task_id and t.owner_id = ${ownerId} and s.status = 'todo'
      and (s.cloud->>'state' = 'queued' or (s.cloud->>'state' = 'rung' and (s.cloud->>'rungAt')::timestamptz < now() - make_interval(mins => ${againMin}))) returning s.id`;
  return r.length;
}
export async function noteCloudFail(ownerId: string, stepId: string): Promise<void> {
  await sql()`update steps s set cloud = s.cloud || jsonb_build_object('failAt', now()) from tasks t where t.id = s.task_id and t.owner_id = ${ownerId} and s.id = ${stepId} and s.cloud is not null`;
}
// sesja w chmurze bierze krok: najwyżej raz (zlecenie musi czekać), krok przechodzi w toku i liczy się czas Claude'a
export async function takeCloudStep(ownerId: string, stepId: string): Promise<boolean> {
  const r = await sql()`update steps s set cloud = s.cloud || jsonb_build_object('state', 'working', 'takenAt', now()),
      status = 'handoff', prev_status = 'todo', handoff_at = now(), agent_started_at = now(), left_at = null from tasks t
    where t.id = s.task_id and t.owner_id = ${ownerId} and s.id = ${stepId} and s.status = 'todo' and s.cloud->>'state' in ('queued', 'rung') returning s.id`;
  return r.length > 0;
}
// paczka 71: sesja w chmurze daje znak życia każdym wywołaniem narzędzia przy kroku (seenAt); bez tego krok wzięty przez sesję,
// która się urwała, pokazywał „Claude w chmurze pracuje” bez końca (krok 05 „Wdróż na produkcję” wisiał od 26.11 do 30.11)
export async function cloudTouch(ownerId: string, stepId: string): Promise<void> {
  await sql()`update steps s set cloud = s.cloud || jsonb_build_object('seenAt', now()) from tasks t
    where t.id = s.task_id and t.owner_id = ${ownerId} and s.id = ${stepId} and s.status = 'handoff' and s.cloud->>'state' = 'working'
      and coalesce((s.cloud->>'seenAt')::timestamptz, '-infinity'::timestamptz) < now() - interval '1 minute'`;
}
// krok wzięty przez chmurę bez znaku życia przez staleMin minut wraca do zrobienia (zlecenie znika, więc kartka ma znów „Uruchom w chmurze”),
// a w rozmowie kroku zostaje linia z powodem; zwraca liczbę zwolnionych kroków
export async function expireCloudSteps(ownerId: string, staleMin: number): Promise<number> {
  const rows = await sql()`update steps s set status = 'todo', prev_status = null, handoff_at = null, agent_started_at = null, cloud = null from tasks t
    where t.id = s.task_id and t.owner_id = ${ownerId} and s.status = 'handoff' and s.cloud->>'state' = 'working'
      and coalesce((s.cloud->>'seenAt')::timestamptz, (s.cloud->>'takenAt')::timestamptz, s.handoff_at) < now() - make_interval(mins => ${staleMin})
    returning s.id, s.task_id, s.title, s.handoff_at`;
  for (const r of rows) {
    await addChat(ownerId, r.taskId as string, "agent", `Claude w chmurze nie skończył kroku „${shortTitle(r.title as string, 70)}” i przestał się odzywać (sesja się urwała), więc krok wrócił do zrobienia. „Uruchom w chmurze” zleci go jeszcze raz.`, { stepId: r.id });
  }
  return rows.length;
}

// ---------- czat ----------
// seenAt: agent wziął wiadomość do opracowania w bieżącym biegu; answeredAt: załatwiona (reply_chat albo odpowiedź agenta w aplikacji); obie null = czeka w kolejce
export type ChatMessage = { id: string; role: "user" | "agent"; text: string; actions: unknown; createdAt: string; seenAt: string | null; answeredAt: string | null };
const rowToChat = (r: Row): ChatMessage => ({ id: r.id as string, role: r.role as "user" | "agent", text: r.text as string, actions: r.actions, createdAt: iso(r.createdAt) as string, seenAt: iso(r.seenAt), answeredAt: iso(r.answeredAt) });
// before: kursor (created_at) do wczytywania starszych wpisów w historii rozmowy
// wątek rozmowy w zadaniu (paczka 57): undefined = cała rozmowa (kontekst agenta), null = wątek samego zadania (wiadomości bez kroku), id = wątek kroku
export type ChatThread = string | null | undefined;
// paczka 68: kopii odpowiedzi z paczki 62 (echo) nie ma już nigdzie; stare kopie w bazie są ukryte we wszystkich wątkach.
// Wiadomość Piotra, na którą Claude odpowiedział w innym wątku, dostaje pod dymkiem odnośnik do miejsca odpowiedzi (answerPlaces)
const noEcho = () => sql()`and coalesce(actions->>'echo', '') = ''`;
const threadSql = (t: ChatThread) => (t === undefined ? noEcho() : t === null ? sql()`${noEcho()} and (actions->>'stepId') is null` : sql()`${noEcho()} and actions->>'stepId' = ${t}`);
export async function listChat(ownerId: string, taskId: string | null, limit = 20, before: string | null = null, thread?: ChatThread): Promise<ChatMessage[]> {
  const cut = before ?? "9999-12-31T00:00:00Z";
  const rows = taskId
    ? await sql()`select * from chat_messages where owner_id = ${ownerId} and task_id = ${taskId} ${threadSql(thread)} and created_at < ${cut} order by created_at desc limit ${limit}`
    : await sql()`select * from chat_messages where owner_id = ${ownerId} and task_id is null and created_at < ${cut} order by created_at desc limit ${limit}`;
  return rows.reverse().map(rowToChat);
}
// seen: wiadomość Piotra już załatwiona (agent w aplikacji odpowiedział od razu); bez tego czeka na mostek albo automat jako praca
export async function addChat(ownerId: string, taskId: string | null, role: "user" | "agent", text: string, actions?: unknown, opts: { seen?: boolean } = {}): Promise<string> {
  const seen = role === "agent" || opts.seen ? new Date() : null;
  const [r] = await sql()`insert into chat_messages (owner_id, task_id, role, text, actions, seen_at, answered_at) values (${ownerId}, ${taskId}, ${role}, ${text}, ${actions ? sql().json(actions as never) : null}, ${seen}, ${seen}) returning id`;
  return r.id as string;
}
// wiadomość wzięta do opracowania dawniej niż tyle minut temu i wciąż bez odpowiedzi liczy się jako nowa (bieg mostka padł bez sygnału, automat co godzinę ją weźmie)
export { CHAT_STALE_MIN } from "./feed";   // wiadomość wzięta bez odpowiedzi wraca do kolejki po tylu minutach
import { CHAT_STALE_MIN } from "./feed";
// wiadomości Piotra z głównej kanwy i szybkiego paska (bez zadania), czekające na agenta: polecenie do zrobienia od razu albo nowa praca (paczka 29)
export async function listUnseenCanvasChat(ownerId: string, limit = 30, staleMin = CHAT_STALE_MIN): Promise<ChatMessage[]> {
  const rows = await sql()`select * from chat_messages where owner_id = ${ownerId} and role = 'user' and answered_at is null and task_id is null
      and (seen_at is null or seen_at < now() - make_interval(mins => ${staleMin}))
    order by created_at limit ${limit}`;
  return rows.map(rowToChat);
}
// wiadomości Piotra w zadaniach czekające na agenta (praca dla mostka: odpowiedzieć, dopisać kroki, poprawić szkic); zadanie z taką wiadomością nigdy nie wypada z listy pracy
export async function listUnseenChat(ownerId: string, limit = 30, staleMin = CHAT_STALE_MIN): Promise<(ChatMessage & { taskId: string; taskTitle: string })[]> {
  const rows = await sql()`select c.*, t.title as task_title from chat_messages c join tasks t on t.id = c.task_id
    where c.owner_id = ${ownerId} and c.role = 'user' and c.answered_at is null and c.task_id is not null and t.deleted_at is null
      and (c.seen_at is null or c.seen_at < now() - make_interval(mins => ${staleMin}))
    order by c.created_at limit ${limit}`;
  return rows.map((r) => ({ ...rowToChat(r), taskId: r.taskId as string, taskTitle: r.taskTitle as string }));
}
// wiadomości Piotra bez odpowiedzi w jednym zadaniu (linia stanu pod dymkiem, karta nad dokiem, pasek nad kanwą, blokada samozamknięcia)
// taskId null = główna kanwa
export async function listPendingChat(ownerId: string, taskId: string | null, thread?: ChatThread): Promise<ChatMessage[]> {
  const rows = await sql()`select * from chat_messages where owner_id = ${ownerId} and ${taskId ? sql()`task_id = ${taskId}` : sql()`task_id is null`} ${taskId ? threadSql(thread) : sql()``} and role = 'user' and answered_at is null order by created_at`;
  return rows.map(rowToChat);
}
// paczka 70: identyczna wiadomość Piotra w tym samym miejscu (zadanie albo główna kanwa) z ostatnich 30 minut wciąż bez odpowiedzi
export async function hasPendingSame(ownerId: string, taskId: string | null, text: string): Promise<boolean> {
  const t = text.trim(); if (!t) return false;
  const [r] = await sql()`select 1 from chat_messages where owner_id = ${ownerId} and ${taskId ? sql()`task_id = ${taskId}` : sql()`task_id is null`}
    and role = 'user' and answered_at is null and btrim(text) = ${t} and created_at > now() - interval '30 minutes' limit 1`;
  return !!r;
}
// paczka 57: wspólny krok wiadomości (wątek, do którego należą); null, gdy są bez kroku albo z różnych kroków
export async function chatStepOf(ownerId: string, taskId: string, ids: string[]): Promise<string | null> {
  if (!ids.length) return null;
  const rows = await sql()`select distinct actions->>'stepId' as step_id from chat_messages where owner_id = ${ownerId} and task_id = ${taskId} and id in ${sql()(ids)}`;
  return rows.length === 1 && rows[0].stepId ? (rows[0].stepId as string) : null;
}
// paczka 68: gdzie leży odpowiedź na wiadomości Piotra (wątek kroku albo zadania, godzina); bez kopii w wątku wiadomości
export async function answerPlaces(ownerId: string, taskId: string, ids: string[]): Promise<Map<string, { stepId: string | null; at: string }>> {
  const out = new Map<string, { stepId: string | null; at: string }>();
  if (!ids.length) return out;
  const rows = await sql()`select actions->'answers' as answers, actions->>'stepId' as step_id, created_at from chat_messages
    where owner_id = ${ownerId} and task_id = ${taskId} and role = 'agent' ${noEcho()} and actions->'answers' ?| ${pgArr(ids)}::text[] order by created_at`;
  for (const r of rows) for (const id of (r.answers as string[]) ?? []) if (ids.includes(id) && !out.has(id)) out.set(id, { stepId: (r.stepId as string | null) ?? null, at: iso(r.createdAt) as string });
  return out;
}
// paczka 57: wątki kroków w rozmowie zadania (skróty w historii widoku zadania): ile wpisów, ostatni wpis, ile wiadomości Piotra czeka; najświeższe pierwsze
export type ChatThreadInfo = { stepId: string; n: number; lastAt: string; pending: number };
export async function listChatThreads(ownerId: string, taskId: string): Promise<ChatThreadInfo[]> {
  const rows = await sql()`select actions->>'stepId' as step_id, count(*)::int as n, max(created_at) as last_at,
      count(*) filter (where role = 'user' and answered_at is null)::int as pending
    from chat_messages where owner_id = ${ownerId} and task_id = ${taskId} and actions->>'stepId' is not null ${noEcho()}
    group by 1 order by max(created_at) desc`;
  return rows.map((r) => ({ stepId: r.stepId as string, n: Number(r.n), lastAt: iso(r.lastAt) as string, pending: Number(r.pending) }));
}
// paczka 57, krok 03: wspólna pamięć rozmów. Wiadomości Piotra i odpowiedzi na kartkach decyzji z innych zadań (z nazwą zadania i numerem kroku):
// agent sprawdza, czy nowa prośba nie kłóci się z wcześniejszą decyzją. Bez słów: najświeższe decyzje (np. w tym samym projekcie).
export async function searchHistory(ownerId: string, q: string, o: { excludeTaskId?: string | null; projectId?: string | null; limit?: number; days?: number } = {}): Promise<HistoryHit[]> {
  const words = queryWords(q), limit = Math.min(Math.max(o.limit ?? 15, 1), 40);
  if (q.trim() && !words.length) return [];   // same znaki albo krótkie słowa: nie ma czego szukać (pusty tekst = najświeższe)
  const pat = (w: string) => "%" + stem(w).replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const pats = words.map(pat);
  const any = (col: ReturnType<typeof threadSql>) => (pats.length ? sql()`and ${col} ilike any(array(select jsonb_array_elements_text(${sql().json(pats)})))` : sql()``);
  const scope = sql()`t.owner_id = ${ownerId} and t.deleted_at is null ${o.excludeTaskId ? sql()`and t.id <> ${o.excludeTaskId}` : sql()``} ${o.projectId ? sql()`and t.project_id = ${o.projectId}` : sql()``}
    ${o.days ? sql()`and t.updated_at > now() - make_interval(days => ${o.days})` : sql()``}`;
  const no = sql()`(select count(*)::int from steps s2 where s2.task_id = s.task_id and (s2.position, s2.created_at) <= (s.position, s.created_at))`;
  const hay = sql()`(t.title || ' ' || coalesce(s.title, '') || ' ' || c.text)`;
  const [chat, dec] = await Promise.all([
    sql()`select c.text, c.created_at as at, t.id as task_id, t.title as task_title, (t.done_at is not null) as task_done, s.id as step_id, s.title as step_title, case when s.id is null then null else ${no} end as step_no
      from chat_messages c join tasks t on t.id = c.task_id left join steps s on s.id::text = c.actions->>'stepId'
      where c.role = 'user' and ${scope} ${any(hay)} order by c.created_at desc limit 200`,
    sql()`select q.b as block, s.output, s.updated_at as at, t.id as task_id, t.title as task_title, (t.done_at is not null) as task_done, s.id as step_id, s.title as step_title, ${no} as step_no
      from steps s join tasks t on t.id = s.task_id cross join lateral jsonb_array_elements(case when jsonb_typeof(s.blocks) = 'array' then s.blocks else '[]'::jsonb end) q(b)
      where ${scope} and q.b->>'type' = 'question' and coalesce(q.b->>'answer', '') <> ''
        ${any(sql()`(t.title || ' ' || s.title || ' ' || (q.b->>'text') || ' ' || (q.b->>'answer') || ' ' || s.output)`)} order by s.updated_at desc limit 200`,
  ]);
  const hits: HistoryHit[] = [
    ...chat.map((r) => ({ kind: "chat" as const, taskId: r.taskId as string, taskTitle: r.taskTitle as string, taskDone: !!r.taskDone, stepId: (r.stepId as string) ?? null, stepTitle: (r.stepTitle as string) ?? null, stepNo: r.stepNo == null ? null : Number(r.stepNo), at: iso(r.at) as string, text: r.text as string })),
    ...dec.map((r) => { const b = r.block as { text?: string; answer?: string }; const out = String(r.output ?? "").trim();
      return { kind: "decision" as const, taskId: r.taskId as string, taskTitle: r.taskTitle as string, taskDone: !!r.taskDone, stepId: r.stepId as string, stepTitle: r.stepTitle as string, stepNo: Number(r.stepNo), at: iso(r.at) as string,
        text: `${b.text ?? ""} → ${b.answer ?? ""}${out && out !== b.answer ? ` (${out.slice(0, 300)})` : ""}` }; }),
  ];
  return rankHits(hits, words, limit);
}
// paczka 32: wiadomości bez odpowiedzi napisane przy kroku (kanwa główna: kafelek zadania liczy stan z kroków, krok z prośbą czeka na agenta)
export async function listPendingStepChat(ownerId: string): Promise<{ actions: unknown; createdAt: string }[]> {
  const rows = await sql()`select actions, created_at from chat_messages where owner_id = ${ownerId} and role = 'user' and answered_at is null and task_id is not null and actions->>'stepId' is not null`;
  return rows.map((r) => ({ actions: r.actions, createdAt: iso(r.createdAt) as string }));
}
// ile wiadomości bez odpowiedzi ma każde zadanie (chip „2 wiadomości” na kafelku); taskId zawęża do jednego zadania
export async function countPendingChat(ownerId: string, taskId: string | null = null): Promise<Map<string, number>> {
  const rows = await sql()`select task_id, count(*)::int as n from chat_messages where owner_id = ${ownerId} and role = 'user' and answered_at is null and task_id is not null
    ${taskId ? sql()`and task_id = ${taskId}` : sql()``} group by task_id`;
  return new Map(rows.map((r) => [r.taskId as string, Number(r.n)]));
}
// agent wziął wiadomości do opracowania (list_work): od teraz „w pracy”, aż reply_chat je załatwi albo bieg skończy się bez odpowiedzi
export async function markChatSeen(ownerId: string, where: { ids?: string[]; taskId?: string }): Promise<void> {
  if (where.ids) { if (where.ids.length) await sql()`update chat_messages set seen_at = now() where owner_id = ${ownerId} and id in ${sql()(where.ids)} and answered_at is null`; }
  else if (where.taskId) await sql()`update chat_messages set seen_at = now() where owner_id = ${ownerId} and task_id = ${where.taskId} and role = 'user' and answered_at is null`;
}
// reply_chat: załatwione wiadomości (wskazane albo wszystkie dotychczasowe w zadaniu); zwraca ich id, żeby odpowiedź w historii wiązała się z prośbami
export async function markChatAnswered(ownerId: string, taskId: string | null, ids?: string[]): Promise<string[]> {
  if (ids && !ids.length) return [];
  const rows = await sql()`update chat_messages set answered_at = now(), seen_at = coalesce(seen_at, now())
    where owner_id = ${ownerId} and ${taskId ? sql()`task_id = ${taskId}` : sql()`task_id is null`} and role = 'user' and answered_at is null ${ids ? sql()`and id in ${sql()(ids)}` : sql()``} returning id`;
  return rows.map((r) => r.id as string);
}
// „Wycofaj” w dymku kolejki (paczka 18): Piotr zabiera swoje wiadomości bez odpowiedzi z kolejki agenta; zostają w historii rozmowy z oznaczeniem withdrawn
export async function withdrawChat(ownerId: string, taskId: string | null): Promise<number> {
  const rows = await sql()`update chat_messages set answered_at = now(), seen_at = coalesce(seen_at, now()), actions = coalesce(actions, '{}'::jsonb) || '{"withdrawn": true}'::jsonb
    where owner_id = ${ownerId} and ${taskId ? sql()`task_id = ${taskId}` : sql()`task_id is null`} and role = 'user' and answered_at is null returning id`;
  return rows.length;
}
// wiadomości wzięte w biegu, który właśnie się skończył, a bez odpowiedzi: wracają do kolejki (następny bieg widzi je jako NOWE); nic nie ginie po cichu
async function requeueChat(ownerId: string, since: Date | string | null): Promise<void> {
  if (!since) return;
  await sql()`update chat_messages set seen_at = null where owner_id = ${ownerId} and role = 'user' and answered_at is null and seen_at is not null and seen_at >= ${new Date(since)}`;
}
// zadanie z wszystkimi krokami gotowymi i bez wiadomości czekających na odpowiedź: kończy się samo; zwraca true, gdy właśnie się zakończyło
export async function closeIfDone(ownerId: string, taskId: string): Promise<boolean> {
  const t = await getTask(ownerId, taskId);
  if (!t || t.doneAt || !t.steps.length || !t.steps.every((s) => s.status === "done")) return false;
  const [pending] = await sql()`select 1 from chat_messages where owner_id = ${ownerId} and task_id = ${taskId} and role = 'user' and answered_at is null limit 1`;
  if (pending) return false;
  const rows = await sql()`update tasks set done_at = now() where id = ${taskId} and owner_id = ${ownerId} and done_at is null returning id`;
  if (rows.length && t.repeat) await repeatTask(ownerId, t);
  return rows.length > 0;
}

// Powtarzanie (paczka 40, krok 02 zadania „Cykliczne terminy zadań i kroków”): kolejne wystąpienie powstaje od razu po zakończeniu.
// Kolejny termin liczy się od poprzedniego terminu według reguły (jak w kalendarzu; bez terminu: od dziś), rodzaj terminu zostaje.
// Reguła przechodzi na nowe wystąpienie, a stare ją traci: zostaje w archiwum z historią, a ponowne otwarcie i zamknięcie go nie tworzy drugiej kopii.
const nextOf = (due: string | null, r: Repeat) => nextDue(due ?? dayKey(new Date()), r);

// krok z powtarzaniem: nowy krok tuż za nim w tym samym zadaniu, od nowa (bez kartki, czasu i wyniku), bez zależności
async function repeatStep(taskId: string, st: Step): Promise<void> {
  const r = st.repeat!;
  await sql().begin(async (tx) => {
    await tx`update steps set position = position + 1 where task_id = ${taskId} and position > ${st.position}`;
    await tx`insert into steps (task_id, position, title, detail, tool, needs_approval, est_min, link, connection_id, work_level, attachment_ids, due, due_kind, repeat)
      values (${taskId}, ${st.position + 1}, ${st.title}, ${st.detail}, ${st.tool}, ${st.needsApproval}, ${st.estMin}, ${st.link}, ${st.connectionId}, ${st.workLevel ?? null},
        ${st.attachmentIds ? pgArr(st.attachmentIds) : null}::uuid[], ${nextOf(st.due ?? null, r)}, ${st.dueKind ?? "by"}, ${tx.json(r)})`;
    await tx`update steps set repeat = null where id = ${st.id}`;
  });
}

// zadanie z powtarzaniem: nowe zadanie z kolejnym terminem i tymi samymi krokami od nowa (te same zależności między krokami);
// terminy kroków przesuwają się o tyle dni, o ile przesunął się termin zadania
async function repeatTask(ownerId: string, t: Task): Promise<void> {
  const r = t.repeat!;
  const due = nextOf(t.due, r);
  const shift = t.due ? Math.round((Date.parse(due + "T12:00:00Z") - Date.parse(t.due + "T12:00:00Z")) / 864e5) : 0;
  const move = (d: string | null | undefined) => (d ? new Date(Date.parse(d + "T12:00:00Z") + shift * 864e5).toISOString().slice(0, 10) : null);
  const idx = new Map(t.steps.map((x, i) => [x.id, i + 1]));
  const n = await createTask(ownerId, {
    title: t.title, summary: t.summary, source: t.source, level: t.level, projectId: t.projectId, due, dueKind: t.dueKind, repeat: r,
    steps: t.steps.map((x) => ({ title: x.title, detail: x.detail, tool: x.tool, needsApproval: x.needsApproval, estMin: x.estMin, link: x.link ?? undefined,
      connectionId: x.connectionId, workLevel: x.workLevel ?? null, dependsOn: x.dependsOn.flatMap((d) => (idx.has(d) ? [`n${idx.get(d)}`] : [])) })),
  });
  // terminy i powtarzanie kroków (addSteps ich nie zna)
  for (const [i, x] of t.steps.entries()) {
    if (!x.due && !x.repeat) continue;
    await sql()`update steps set due = ${move(x.due)}, due_kind = ${x.dueKind ?? "by"}, repeat = ${x.repeat ? sql().json(x.repeat) : null} where id = ${n.steps[i].id}`;
  }
  await sql()`update tasks set repeat = null where id = ${t.id}`;
}
// stempel zmian dla pulsu przeglądarki: ostatnia zmiana zadania, kroków, rozmowy i pytań (jednego zadania albo wszystkich)
// odcisk wszystkiego, z czego liczy się lista pracy (zadania, kroki, zależności, wiadomości, pytania, próbki czasu, ważność projektów, ustawienia):
// jeden mały wiersz zamiast całej bazy zadań; mostek pyta co kilkanaście sekund, a pełną listę liczymy tylko, gdy odcisk się zmieni
export async function workStamp(ownerId: string): Promise<string> {
  const [r] = await sql()`select concat_ws('|',
      (select max(updated_at)::text || '#' || count(*) from tasks where owner_id = ${ownerId}),
      (select max(s.updated_at)::text || '#' || count(*) from steps s join tasks t on t.id = s.task_id where t.owner_id = ${ownerId}),
      (select count(*) from task_dependencies d join tasks t on t.id = d.task_id where t.owner_id = ${ownerId}),
      (select count(*) from step_dependencies d join steps s on s.id = d.step_id join tasks t on t.id = s.task_id where t.owner_id = ${ownerId}),
      (select max(greatest(created_at, seen_at, answered_at))::text || '#' || count(*) from chat_messages where owner_id = ${ownerId}),
      (select max(greatest(asked_at, answered_at, seen_at))::text || '#' || count(*) from questions where owner_id = ${ownerId}),
      (select max(at)::text || '#' || count(*) from time_samples where owner_id = ${ownerId}),
      (select md5(coalesce(string_agg(id::text || ':' || weight, ',' order by id), '')) from projects where owner_id = ${ownerId}),
      (select md5(settings::text) from users where id = ${ownerId})
    ) as k`;
  return (r?.k as string) ?? "";
}
export async function changeStamp(ownerId: string, taskId: string | null): Promise<string> {
  const [r] = taskId
    ? await sql()`select greatest(
        (select max(updated_at) from tasks where id = ${taskId} and owner_id = ${ownerId}),
        (select max(updated_at) from steps where task_id = ${taskId}),
        (select max(greatest(created_at, coalesce(seen_at, created_at), coalesce(answered_at, created_at))) from chat_messages where owner_id = ${ownerId} and task_id = ${taskId}),
        (select max(greatest(asked_at, coalesce(answered_at, asked_at))) from questions where task_id = ${taskId}),
        (select max(coalesce(fetched_at, '1970-01-01')) from facts where task_id = ${taskId} or step_id in (select id from steps where task_id = ${taskId}))
      ) as at`
    : await sql()`select greatest(
        (select max(updated_at) from tasks where owner_id = ${ownerId}),
        (select max(s.updated_at) from steps s join tasks t on t.id = s.task_id where t.owner_id = ${ownerId}),
        (select max(greatest(created_at, coalesce(seen_at, created_at), coalesce(answered_at, created_at))) from chat_messages where owner_id = ${ownerId}),
        (select max(greatest(asked_at, coalesce(answered_at, asked_at))) from questions where owner_id = ${ownerId})
      ) as at`;
  return iso(r?.at) ?? "0";
}

// ---------- pamięć układu ----------
export async function getLayoutMemory(ownerId: string, app: string): Promise<Block[] | null> {
  const [r] = await sql()`select blocks from layout_memory where owner_id = ${ownerId} and source_app = ${app} and kind = 'step'`;
  if (!r) return null;
  const p = Blocks.safeParse(r.blocks); return p.success ? p.data : null;
}
export async function setLayoutMemory(ownerId: string, app: string, blocks: Block[]): Promise<void> {
  await sql()`insert into layout_memory (owner_id, source_app, kind, blocks) values (${ownerId}, ${app}, 'step', ${sql().json(sanitizeBlocks(blocks) as never)})
    on conflict (owner_id, source_app, kind) do update set blocks = excluded.blocks, updated_at = now()`;
}

// ---------- grupy na kanwie ----------
// tablica jako parametr: bez typów z bazy (db.ts, fetch_types: false) podajemy ją jako literał tekstowy „{"a","b"}” z rzutowaniem w zapytaniu
export const pgArr = (xs: readonly string[]): string => `{${xs.map((x) => `"${String(x).replace(/["\\]/g, "\\$&")}"`).join(",")}}`;
// uuid[] z bazy: bez pobierania typów przy połączeniu (db.ts, fetch_types: false) sterownik oddaje tablicę jako tekst „{a,b}”
const uuidArray = (v: unknown): string[] => Array.isArray(v) ? (v as string[]) : typeof v === "string" ? v.replace(/^\{|\}$/g, "").split(",").filter(Boolean) : [];
export type Group = { id: string; taskId: string | null; name: string; color: number; x: number; y: number; w: number; h: number; members: string[]; auto: boolean; lane: string | null };
export async function listGroups(ownerId: string, taskId: string | null): Promise<Group[]> {
  const rows = taskId
    ? await sql()`select * from canvas_groups where owner_id = ${ownerId} and task_id = ${taskId} order by created_at`
    : await sql()`select * from canvas_groups where owner_id = ${ownerId} and task_id is null order by created_at`;
  return rows.map((r) => ({ id: r.id as string, taskId: (r.taskId as string) ?? null, name: r.name as string, color: Number(r.color), x: Number(r.x), y: Number(r.y), w: Number(r.w), h: Number(r.h), members: uuidArray(r.members), auto: !!r.auto, lane: (r.lane as string) ?? null }));
}
export async function createGroup(ownerId: string, taskId: string | null, name: string, members: string[], rect?: { x: number; y: number; w: number; h: number }, opts?: { lane?: string; color?: number }): Promise<Group> {
  const [{ n }] = await sql()`select count(*)::int as n from canvas_groups where owner_id = ${ownerId}`;
  // kolumny prostokąta są całkowite, a kanwa liczy w ułamkach (powiększenie, środek widoku): ułamek wywracał zapis grupy
  const r0 = rect ? roundRect(rect) : { x: 0, y: 0, w: 0, h: 0 };
  const [r] = await sql()`insert into canvas_groups (owner_id, task_id, name, color, x, y, w, h, members, auto) values (${ownerId}, ${taskId}, ${name.slice(0, 60)}, ${opts?.color ?? Number(n) % 8}, ${r0.x}, ${r0.y}, ${r0.w}, ${r0.h}, ${pgArr(members)}::uuid[], ${!rect}) returning id`;
  if (opts?.lane) await sql()`update canvas_groups set lane = ${opts.lane} where id = ${r.id as string}`;
  await releaseMembers(ownerId, taskId, r.id as string, members);
  return (await listGroups(ownerId, taskId)).find((g) => g.id === r.id)!;
}
function roundRect(r: { x: number; y: number; w: number; h: number }) {
  const i = (v: number) => Math.round(Number(v) || 0);
  return { x: i(r.x), y: i(r.y), w: i(r.w), h: i(r.h) };
}
// kafelek należy do jednej grupy na kanwie: wchodząc do nowej, wypada z poprzedniej (inaczej znikał z nowej, bo rysujemy go tylko w pierwszej)
async function releaseMembers(ownerId: string, taskId: string | null, keepId: string, members: string[]): Promise<void> {
  if (!members.length) return;
  await sql()`update canvas_groups set members = array(select m from unnest(members) as m where m <> all(${pgArr(members)}::uuid[]))
    where owner_id = ${ownerId} and task_id is not distinct from ${taskId} and id <> ${keepId} and members && ${pgArr(members)}::uuid[]`;
}
export async function updateGroup(ownerId: string, id: string, patch: Partial<Omit<Group, "id" | "taskId">>): Promise<void> {
  const p: Row = {};
  if (patch.name !== undefined) p.name = patch.name.slice(0, 60);
  for (const k of ["x", "y", "w", "h", "color"] as const) if (patch[k] !== undefined) p[k] = Math.round(Number(patch[k]) || 0);
  if (patch.members !== undefined) p.members = sql()`${pgArr(patch.members)}::uuid[]`;
  if (patch.auto !== undefined) p.auto = patch.auto;
  if (!Object.keys(p).length) return;
  const [g] = await sql()`update canvas_groups set ${sql()(p)} where id = ${id} and owner_id = ${ownerId} returning task_id`;
  if (g && patch.members?.length) await releaseMembers(ownerId, (g.taskId as string) ?? null, id, patch.members);
}
export async function deleteGroup(ownerId: string, id: string): Promise<void> { await sql()`delete from canvas_groups where id = ${id} and owner_id = ${ownerId}`; }

// ---------- wyszukiwanie pełnotekstowe (bez AI) ----------
export async function searchTasks(ownerId: string, q: string, limit = 20): Promise<Task[]> {
  const rows = await sql()`select ${taskCols()} from tasks where owner_id = ${ownerId} and deleted_at is null and (search @@ plainto_tsquery('simple', ${q}) or title ilike ${"%" + q + "%"}) order by created_at desc limit ${limit}`;
  return hydrate(rows);
}

// ---------- kosz / archiwum ----------
// paczka 87 pkt 2 (Archiwum jako kanwa, wariant A): porcja ukończonych zadań od najnowszych. Bez szukania: 7 dni licząc od ostatniego
// zamknięcia przed kursorem (puste tygodnie przeskakuje jedno zapytanie max), z szukaniem: do 60 trafień w bazie. next = kursor następnej porcji.
export const ARCH_DAYS = 7, ARCH_HITS = 60;
export async function archivePage(ownerId: string, before: string, q = ""): Promise<{ tasks: Task[]; next: string | null }> {
  const lite = (rows: Row[]) => hydrate(rows, new Set(rows.map((r) => r.id as string)));
  const term = q.trim();
  if (term) {
    const rows = await sql()`select ${taskCols()} from tasks where owner_id = ${ownerId} and deleted_at is null and done_at is not null and done_at < ${before}
      and (search @@ plainto_tsquery('simple', ${term}) or title ilike ${"%" + term + "%"} or summary ilike ${"%" + term + "%"}) order by done_at desc limit ${ARCH_HITS}`;
    const tasks = await lite(rows);
    return { tasks, next: rows.length === ARCH_HITS ? iso(rows[rows.length - 1].doneAt)! : null };
  }
  // paczka 88: granice liczone w bazie (mikrosekundy) i kursor jako tekst; przez Date w JS (milisekundy) najnowsze zadanie wypadało z porcji
  const [top] = await sql()`select to_char((max(done_at) - make_interval(days => ${ARCH_DAYS})) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as from_at from tasks where owner_id = ${ownerId} and deleted_at is null and done_at is not null and done_at < ${before}`;
  if (!top?.fromAt) return { tasks: [], next: null };
  const from = top.fromAt as string;
  const rows = await sql()`select ${taskCols()} from tasks where owner_id = ${ownerId} and deleted_at is null and done_at < ${before} and done_at > ${from}::timestamptz order by done_at desc`;
  const [more] = await sql()`select exists(select 1 from tasks where owner_id = ${ownerId} and deleted_at is null and done_at is not null and done_at <= ${from}::timestamptz) as more,
    to_char((${from}::timestamptz + interval '1 microsecond') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as next`;
  // kursor „przed” jest wyłączny: zadanie zamknięte dokładnie w chwili from trafi do następnej porcji
  return { tasks: await lite(rows), next: more?.more ? (more.next as string) : null };
}

export const TRASH_DAYS = 30;
export const CHAT_DAYS = 180;   // rozmowa ogólna (bez zadania) znika po pół roku; rozmowa w zadaniu żyje tak długo jak zadanie
export async function purgeExpired(ownerId: string): Promise<number> {
  const rows = await sql()`delete from tasks where owner_id = ${ownerId} and deleted_at is not null and deleted_at < now() - interval '30 days' returning id`;
  await sql()`delete from chat_messages where owner_id = ${ownerId} and task_id is null and created_at < now() - interval '180 days'`;
  await sql()`update attachments set url = null, storage_path = null, data = null where expires_at is not null and expires_at < now() and keep = false and (url is not null or storage_path is not null or data is not null)`;
  return rows.length;
}

// ---------- tokeny i ustawienia (widok ustawień) ----------
export type ApiTokenInfo = { id: string; name: string; kind: TokenKind; createdAt: string; lastUsedAt: string | null; seenAt: string | null; meta: Record<string, unknown> };
export async function listApiTokens(ownerId: string): Promise<ApiTokenInfo[]> {
  // tokeny biegów żyją kilkadziesiąt minut i nie są do zarządzania: lista ich nie pokazuje
  const rows = await sql()`select id, name, kind, created_at, last_used_at, seen_at, meta from api_tokens where owner_id = ${ownerId} and kind <> 'run' order by created_at desc`;
  return rows.map((r) => ({ id: r.id as string, name: r.name as string, kind: (r.kind as TokenKind) ?? "client", createdAt: iso(r.createdAt) as string, lastUsedAt: iso(r.lastUsedAt), seenAt: iso(r.seenAt), meta: (r.meta as Record<string, unknown>) ?? {} }));
}
export async function deleteApiToken(ownerId: string, id: string): Promise<void> {
  await sql()`delete from api_tokens where id = ${id} and owner_id = ${ownerId}`;
}
export async function setUserSettings(ownerId: string, patch: Record<string, unknown>): Promise<void> {
  await sql()`update users set settings = settings || ${sql().json(patch as never)} where id = ${ownerId}`;
}
export async function userSettings(ownerId: string): Promise<Record<string, unknown>> {
  const [r] = await sql()`select settings from users where id = ${ownerId}`;
  return (r?.settings as Record<string, unknown>) ?? {};
}
// limit modelu do podanej chwili (z komunikatu Claude Code); jednym zapisem, żeby dwa biegi nie nadpisały sobie limitów
export async function recordModelLimit(ownerId: string, model: string, until: string): Promise<void> {
  await sql()`update users set settings = jsonb_set(settings, '{modelLimits}', coalesce(settings->'modelLimits', '{}'::jsonb) || jsonb_build_object(${model}::text, ${until}::text)) where id = ${ownerId}`;
}
// krok oddany przez bieg: następna próba idzie poziom wyżej (najwyżej MAX_ESCALATION)
export async function bumpEscalation(stepId: string): Promise<void> {
  await sql()`update steps set escalation = least(escalation + 1, ${MAX_ESCALATION}) where id = ${stepId}`;
}

// krok oddany, bo czeka na inny krok (paczka 14, punkt 1): każde oddanie zapisuje cel od nowa (null = nie czeka)
export async function setWaitFor(stepId: string, target: string | null): Promise<void> {
  await sql()`update steps set wait_for = ${target} where id = ${stepId}`;
}

// ---------- mostek na komputerze ----------
// Puls: token rodzaju "bridge" ma seen_at i meta (komputer, silnik, stan). Bieg: jeden otwarty na właściciela (unikalny indeks częściowy),
// więc dwa komputery nie wykonają tej samej pracy; bieg bez sygnału wygasa. Rodzaj biegu: work = praca bez wysyłek, send = jeden zatwierdzony szkic.
export type RunKind = "work" | "send";
// markAt: ostatnie wywołanie MCP, które kończy jakiś etap pracy (get_task, complete_step…): od niego liczy się czas Claude'a na krok bez start_step.
// steps: kroki, których bieg dotknął (serwer MCP zapisuje przy każdym udanym wywołaniu): first = pierwsze dotknięcie, at = ostatnie, what = co zrobił;
// stepId = krok „teraz”. stopAt: Piotr zatrzymał bieg w Task Hub; stoppable: bieg pracy v2 (ma token biegu, więc da się go zatrzymać stąd)
export type RunStep = { first: string; at: string; what: string };
// model, effort: co bieg dostał; focus: grupa pracy „model|wysiłek” (list_work biegu pokazuje tylko ją); modelUsed: pełna nazwa z Claude Code
export type RunModel = { model: string; effort: string; focus: string; fallback: string };
export type BridgeRun = { id: string; bridge: string; startedAt: string; touchedAt: string; endedAt: string | null; outcome: string | null; note: string | null; taskId: string | null; stepId: string | null; kind?: RunKind; markAt?: string | null; closeAt?: string | null; steps?: Record<string, RunStep>; stopAt?: string | null; stoppable?: boolean; model?: string | null; effort?: string | null; focus?: string | null; fallback?: string | null; modelUsed?: string | null; item?: string | null; lockTask?: string | null; lockStep?: string | null };
const rowToRun = (r: Row): BridgeRun => ({ id: r.id as string, bridge: r.bridge as string, startedAt: iso(r.startedAt) as string, touchedAt: iso(r.touchedAt) as string, endedAt: iso(r.endedAt), outcome: (r.outcome as string) ?? null, note: (r.note as string) ?? null, taskId: (r.taskId as string) ?? null, stepId: (r.stepId as string) ?? null, kind: r.kind === "send" ? "send" : "work", markAt: iso(r.markAt), closeAt: iso(r.closeAt), steps: (r.steps as Record<string, RunStep>) ?? {}, stopAt: iso(r.stopAt), stoppable: r.stoppable === true,
  model: (r.model as string) ?? null, effort: (r.effort as string) ?? null, focus: (r.focus as string) ?? null, fallback: (r.fallback as string) ?? null, modelUsed: (r.modelUsed as string) ?? null,
  item: (r.item as string) ?? null, lockTask: (r.lockTask as string) ?? null, lockStep: (r.lockStep as string) ?? null });
// pause: Piotr zatrzymał bieg w Task Hub („Zatrzymaj” w dymku pracy): mostek nie bierze nowej pracy do tej chwili, chyba że Piotr napisze wcześniej
// runs (paczka 75): wszystkie otwarte biegi, od najstarszego; run = pierwszy z nich (miejsca, które pokazują jeden bieg)
export type BridgeStatus = { alive: boolean; seenAt: string | null; name: string | null; meta: Record<string, unknown>; run: BridgeRun | null; runs: BridgeRun[]; pause: string | null };

export async function bridgeSeen(tokenId: string, meta: Record<string, unknown>): Promise<void> {
  await sql()`update api_tokens set seen_at = now(), last_used_at = now(), meta = meta || ${sql().json(meta as never)} where id = ${tokenId} and kind = 'bridge'`;
}
export async function bridgeStatus(ownerId: string, aliveMs: number): Promise<BridgeStatus> {
  const [t] = await sql()`select name, seen_at, meta from api_tokens where owner_id = ${ownerId} and kind = 'bridge' and seen_at is not null order by seen_at desc limit 1`;
  const rs = await sql()`select b.*, exists(select 1 from api_tokens k where k.kind = 'run' and k.scope->>'runId' = b.id::text and k.scope->>'kind' = 'work') as stoppable from bridge_runs b where b.owner_id = ${ownerId} and b.ended_at is null order by b.started_at, b.id`;
  const runs = rs.map(rowToRun);
  const seenAt = t ? (iso(t.seenAt) as string) : null;
  return { alive: !!seenAt && Date.now() - new Date(seenAt).getTime() < aliveMs, seenAt, name: t ? (t.name as string) : null, meta: t ? ((t.meta as Record<string, unknown>) ?? {}) : {}, run: runs[0] ?? null, runs, pause: await stopPause(ownerId) };
}
// meta mostka, który odezwał się ostatnio (np. stan Codex na Macu, paczka 40): jedno małe zapytanie, bez biegu i przerwy
export async function bridgeMeta(ownerId: string, aliveMs: number): Promise<Record<string, unknown> | null> {
  const [t] = await sql()`select meta from api_tokens where owner_id = ${ownerId} and kind = 'bridge' and seen_at > now() - make_interval(secs => ${aliveMs / 1000}) order by seen_at desc limit 1`;
  return t ? ((t.meta as Record<string, unknown>) ?? {}) : null;
}
export async function expireBridgeRuns(ownerId: string, staleMin: number): Promise<number> {
  const rows = await sql()`update bridge_runs set ended_at = now(), outcome = 'stale' where owner_id = ${ownerId} and ended_at is null and touched_at < now() - make_interval(mins => ${staleMin}) returning id, started_at, kind, step_id, outcome, note, item, lock_task`;
  for (const r of rows) await requeueRunChat(ownerId, r);
  await afterRuns(ownerId, rows);
  return rows.length;
}
// stepId: krok biegu wysyłki (ustala też zadanie); bieg pracy wiąże się z krokiem sam, z notatek mostka.
// par (paczka 75): bez niego bieg starej aplikacji, który rusza tylko, gdy nic innego nie pracuje (i blokuje wszystko).
// Z nim: najwyżej par.max otwartych biegów, a pozycja par.claim nie może kolidować z żadnym (ten sam krok, całe zadanie, stary bieg).
// Sprawdzenie i zapis w jednej transakcji z blokadą na właściciela, więc dwa komputery ani dwa miejsca w aplikacji nie wezmą tego samego.
export async function startBridgeRun(ownerId: string, tokenId: string | null, bridge: string, kind: RunKind = "work", stepId: string | null = null, m: RunModel | null = null,
  par?: { max: number; claim: Claim }): Promise<BridgeRun | null> {
  const [s] = stepId ? await sql()`select s.id, s.task_id from steps s join tasks t on t.id = s.task_id where s.id = ${stepId} and t.owner_id = ${ownerId}` : [];
  const c = par?.claim ?? null;
  return sql().begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${"bridge_runs:" + ownerId}))`;
    const open = await tx`select item, lock_task, lock_step from bridge_runs where owner_id = ${ownerId} and ended_at is null`;
    if (!c) { if (open.length) return null; }
    else if (open.length >= par!.max || open.some((o) => conflicts(c, claimOfRun({ item: o.item as string | null, lockTask: o.lockTask as string | null, lockStep: o.lockStep as string | null })))) return null;
    const [r] = await tx`insert into bridge_runs (owner_id, token_id, bridge, kind, step_id, task_id, model, effort, focus, fallback, item, lock_task, lock_step)
      values (${ownerId}, ${tokenId}, ${bridge.slice(0, 80)}, ${kind}, ${s?.id ?? null}, ${s?.taskId ?? null}, ${m?.model || null}, ${m?.effort || null}, ${m?.focus ?? null}, ${m?.fallback || null},
        ${c?.key ?? null}, ${c?.taskId || null}, ${c?.stepId || null})
      returning *`;
    return r ? rowToRun(r) : null;
  });
}
// paczka 75: czy krok zablokował inny otwarty bieg jednej pozycji (ten krok albo całe jego zadanie). Bieg bez pozycji (stara aplikacja)
// i bieg, który sam nie ma pozycji, niczego tu nie blokują: stara aplikacja i tak pracuje sama
export async function stepBusyElsewhere(ownerId: string, runId: string, stepId: string): Promise<boolean> {
  const [me] = await sql()`select item from bridge_runs where id = ${runId} and owner_id = ${ownerId}`;
  if (!me?.item) return false;
  const [r] = await sql()`select 1 from bridge_runs b, steps s where s.id = ${stepId}::uuid and b.owner_id = ${ownerId} and b.ended_at is null and b.stop_at is null and b.id <> ${runId}
    and b.item is not null and b.lock_task = s.task_id and (b.lock_step = s.id or b.lock_step is null) limit 1`;
  return !!r;
}
// pozycje kolejki zatrzymane przez Piotra („Zatrzymaj” przy biegu) w ostatnich minutach, jeśli od tego czasu nic nie napisał:
// ich nie bierze żaden bieg do końca przerwy, reszta pracy idzie dalej (paczka 75)
export async function stoppedItems(ownerId: string): Promise<Set<string>> {
  const rows = await sql()`select b.item from bridge_runs b where b.owner_id = ${ownerId} and b.item is not null and b.stop_at > now() - make_interval(mins => ${STOP_PAUSE_MIN})
    and not exists(select 1 from chat_messages m where m.owner_id = ${ownerId} and m.role = 'user' and m.created_at > b.stop_at)`;
  return new Set(rows.map((r) => r.item as string));
}
// wiadomości wzięte w biegu bez odpowiedzi wracają do kolejki; bieg jednej pozycji oddaje tylko wiadomości swojego zadania (albo głównej kanwy),
// bo obok mogą pracować inne biegi, które wzięły swoje wiadomości
async function requeueRunChat(ownerId: string, r: Row): Promise<void> {
  const item = (r.item as string | null) ?? null;
  if (!item) return requeueChat(ownerId, r.startedAt as Date);
  if (item === "chat:canvas") { await sql()`update chat_messages set seen_at = null where owner_id = ${ownerId} and task_id is null and role = 'user' and answered_at is null and seen_at is not null and seen_at >= ${r.startedAt as Date}`; return; }
  if (item.startsWith("chat:") && r.lockTask) await sql()`update chat_messages set seen_at = null where owner_id = ${ownerId} and task_id = ${r.lockTask as string} and role = 'user' and answered_at is null and seen_at is not null and seen_at >= ${r.startedAt as Date}`;
}
// po biegu: jego tokeny przestają działać; bieg wysyłki, po którym krok nie jest zrobiony, cofa zgodę, którą wziął, i zostawia notatkę w rozmowie (bez ponawiania).
// Wysyłkę potwierdzoną przez mostek (completeSend) trzeba zapisać przed zakończeniem biegu.
// Paczka 47: bieg wysyłki, który na pewno niczego nie wysłał (aplikacja widziała, że nie wywołał zapisu w aplikacji docelowej), wraca do wysyłki sam,
// najwyżej SEND_TRIES biegów na jedną zgodę; dopiero potem zgoda wraca do Piotra z notatką „nic nie poszło”.
export const SEND_TRIES = 3;
async function afterRuns(ownerId: string, runs: Row[], opts: { untouched?: boolean } = {}): Promise<void> {
  for (const r of runs) {
    await revokeRunTokens(ownerId, r.id as string);
    if (r.kind !== "send" || !r.stepId) continue;
    const stepId = r.stepId as string;
    const [s] = await sql()`select task_id, title, status, blocks, send_started_at, approved_at from steps where id = ${stepId}`;
    if (!s || s.status === "done") continue;
    // samo ponowienie: zgoda zostaje, znika tylko znacznik wysyłki, więc mostek weźmie ten szkic w następnym biegu wysyłki
    if (opts.untouched && s.sendStartedAt && s.approvedAt && r.outcome !== "stopped") {
      const [n] = await sql()`select count(*)::int as n from bridge_runs where owner_id = ${ownerId} and kind = 'send' and step_id = ${stepId} and started_at >= ${s.approvedAt as Date}`;
      if (((n?.n as number) ?? 0) < SEND_TRIES) {
        await sql()`update steps set send_started_at = null where id = ${stepId} and send_started_at is not null`;
        continue;
      }
    }
    // znacznik wysyłki jest tego biegu (jeden otwarty bieg na właściciela): jego zgoda wraca do Piotra. Bez znacznika Piotr już ją cofnął
    // („Zatrzymaj”) albo zatwierdził szkic od nowa w trakcie biegu: nowej zgody nie ruszamy
    if (s.sendStartedAt) await clearApproval(ownerId, stepId);
    // notatka zawsze, bo treść mogła wyjść; nie, gdy bieg sam powiedział w rozmowie, co się stało (leave_step, wysyłka po wycofaniu zgody)
    const [said] = await sql()`select 1 from chat_messages where owner_id = ${ownerId} and task_id = ${s.taskId as string} and role = 'agent' and created_at >= ${r.startedAt as Date} and actions->>'stepId' = ${stepId} limit 1`;
    if (said) continue;
    const blocks = parseBlocks(s.blocks), d = draftOf({ blocks });
    // commit z aplikacji na Macu: aplikacja wie, co się nie udało (np. commit jest, push nie), więc piszemy powód
    const why = d && isGitDraft(d, blocks) && r.outcome === "error" && typeof r.note === "string" && r.note.trim() ? r.note.trim().slice(0, 500).replace(/([^.!?])$/, "$1.") : "";
    const app = d?.target.app ?? "aplikacji docelowej";
    if (why) { await addChat(ownerId, s.taskId as string, "agent", `Commit nie wyszedł: ${why} Szkic wrócił do zatwierdzenia; zatwierdź go ponownie, gdy to poprawisz.`, { stepId }); continue; }
    if (opts.untouched) { await addChat(ownerId, s.taskId as string, "agent", notSentNote(app, s.title as string), { stepId }); continue; }
    // paczka 50: bieg skończył się bez linii wyniku, ale powiedział, czemu nie wysłał (ostatnie zdanie biegu), albo inna wysyłka tego zadania
    // do tej samej aplikacji chwilę wcześniej oddała krok z powodem: Piotr dostaje ten powód zamiast „nie została potwierdzona”
    const reason = r.outcome === "done" ? runReason(r.note) : null;
    if (reason && manualOf(reason) && (await handToOwner(ownerId, stepId, reason))) continue;
    const known = reason ?? (r.outcome === "stopped" ? null : await siblingReason(ownerId, s.taskId as string, stepId, app));
    if (known) { await addChat(ownerId, s.taskId as string, "agent", leaveChat(s.title as string, known, false), { stepId, why: known }); continue; }
    await addChat(ownerId, s.taskId as string, "agent", unconfirmedSendNote(app, s.title as string), { stepId });
  }
}
// ostatnie zdanie biegu wysyłki (aplikacja na Macu wysyła je jako note), gdy to prawdziwy powód, a nie zastępczy napis aplikacji
const RUN_FILLERS = new Set(["zrobione", "błąd bez komunikatu", "ok", "done"]);
export function runReason(note: unknown): string | null {
  if (typeof note !== "string") return null;
  const t = note.replace(/\s+/g, " ").trim().slice(0, 600);
  return t.length >= 12 && !RUN_FILLERS.has(t.toLowerCase().replace(/[.!]+$/, "")) ? t : null;
}
// powód, z którym inna wysyłka tego zadania do tej samej aplikacji oddała krok w ostatnich 2 godzinach (np. dwa odpięcia w ClickUpie po kolei)
async function siblingReason(ownerId: string, taskId: string, stepId: string, app: string): Promise<string | null> {
  const rows = await sql()`select m.actions->>'why' as why, m.actions->>'app' as app, s.title, s.blocks from chat_messages m join steps s on s.id::text = m.actions->>'stepId'
    where m.owner_id = ${ownerId} and m.task_id = ${taskId} and m.role = 'agent' and m.created_at > now() - interval '2 hours'
      and coalesce(m.actions->>'why', '') <> '' and m.actions->>'stepId' <> ${stepId} order by m.created_at desc limit 5`;
  const want = normalizeTool(app);
  for (const x of rows) {
    const other = (x.app as string | null) ?? draftOf({ blocks: parseBlocks(x.blocks) })?.target.app ?? null;
    if (!other || normalizeTool(other) !== want) continue;
    const why = x.why as string, label = toolLabel(want);
    return `Ten sam powód co przy kroku „${shortTitle(x.title as string, 60)}”: ${manualOf(why) ? `${label} nie pozwala zrobić tego przez konektor, więc trzeba to zrobić ręcznie w ${label}.` : why}`;
  }
  return null;
}
// bieg, który aplikacja na Macu ma przerwać przy najbliższym sygnale: zatrzymany w Task Hub (stop_at) albo bieg wysyłki, którego zgodę Piotr wycofał
// („Zatrzymaj” na karcie kasuje znacznik wysyłki) lub który sam oddał krok (stara aplikacja bez tego doczeka do końca, a krok i tak się nie zamknie)
export async function runCancelled(ownerId: string, runId: string): Promise<boolean> {
  const [r] = await sql()`select b.stop_at, b.kind, s.status, s.send_started_at from bridge_runs b left join steps s on s.id = b.step_id where b.id = ${runId} and b.owner_id = ${ownerId} and b.ended_at is null`;
  if (!r) return false;
  return !!r.stopAt || (r.kind === "send" && !!r.status && r.status !== "done" && !r.sendStartedAt);
}
// „Zatrzymaj” w dymku pracy: bieg pracy v2 dostaje stop_at, jego token gaśnie (konektor Task Hub przestaje odpowiadać, Claude Code kończy), aplikacja
// na Macu przerywa go przy najbliższym sygnale, a mostek bierze nową pracę po przerwie (STOP_PAUSE_MIN) albo od razu, gdy Piotr napisze.
// Zwraca koniec przerwy; null dla biegu v1 (bez tokenu biegu), wysyłki, skończonego albo już zatrzymanego
export const STOP_PAUSE_MIN = 10;
const pauseEnd = (stopAt: Date | string) => new Date(new Date(stopAt).getTime() + STOP_PAUSE_MIN * 60_000).toISOString();
export async function stopRun(ownerId: string, runId: string): Promise<string | null> {
  const [r] = await sql()`update bridge_runs b set stop_at = now(), touched_at = now() where b.id = ${runId} and b.owner_id = ${ownerId} and b.ended_at is null and b.stop_at is null and b.kind = 'work'
    and exists(select 1 from api_tokens k where k.owner_id = ${ownerId} and k.kind = 'run' and k.scope->>'runId' = b.id::text and k.scope->>'kind' = 'work') returning b.stop_at`;
  if (!r) return null;
  await revokeRunTokens(ownerId, runId);
  return pauseEnd(r.stopAt as Date);
}
// przerwa po „Zatrzymaj”: do STOP_PAUSE_MIN od zatrzymania, chyba że Piotr od tego czasu napisał (wtedy mostek rusza od razu); koniec przerwy albo null
// Paczka 75: tylko bieg starej aplikacji (bez pozycji) wstrzymuje całą pracę; zatrzymany bieg jednej pozycji wstrzymuje tylko ją (stoppedItems)
export async function stopPause(ownerId: string): Promise<string | null> {
  const [r] = await sql()`select b.stop_at from bridge_runs b where b.owner_id = ${ownerId} and b.item is null and b.stop_at > now() - make_interval(mins => ${STOP_PAUSE_MIN})
    and not exists(select 1 from chat_messages m where m.owner_id = ${ownerId} and m.role = 'user' and m.created_at > b.stop_at) order by b.stop_at desc limit 1`;
  return r ? pauseEnd(r.stopAt as Date) : null;
}
// note: co mostek robi teraz („start_step: id”, „Bash: npm test”); z którym zadaniem i krokiem bieg jest związany, zapisuje serwer MCP (runTouch)
export async function touchBridgeRun(ownerId: string, id: string, note?: string, modelUsed?: string): Promise<boolean> {
  const p: Row = { touched_at: new Date() };
  if (note !== undefined) p.note = note.slice(0, 200);
  if (modelUsed !== undefined && isModelName(modelUsed)) p.model_used = modelUsed.trim();
  const rows = await sql()`update bridge_runs set ${sql()(p)} where id = ${id} and owner_id = ${ownerId} and ended_at is null returning id`;
  return rows.length > 0;
}
// otwarty, niezatrzymany bieg pracy (stary mostek v1 woła MCP tokenem mostka, nie biegu: jego wywołania liczą się do tego biegu)
export async function openRunId(ownerId: string): Promise<string | null> {
  const [r] = await sql()`select id from bridge_runs where owner_id = ${ownerId} and ended_at is null and stop_at is null and kind = 'work' order by started_at limit 1`;
  return r ? (r.id as string) : null;
}
// ślad wywołania MCP w biegu, jednym zapisem: krok „teraz” (stepId + taskId; end = ten krok się skończył; samo taskId = zadanie, krok zostaje, gdy jego),
// i kroki, których bieg dotknął (touched: co zrobił), z pierwszym i ostatnim dotknięciem. Kroki spoza zadań właściciela odpadają. Zatrzymany bieg nie zapisuje
export async function runTouch(ownerId: string, runId: string, o: { stepId?: string | null; taskId?: string | null; end?: string | null; touched?: { id: string; what: string }[] }): Promise<boolean> {
  const s = sql();
  const at = new Date().toISOString();
  const wanted = (o.touched ?? []).map((x) => x.id);
  const owned = wanted.length ? new Set((await s`select s.id from steps s join tasks t on t.id = s.task_id where s.id = any(${pgArr(wanted)}::uuid[]) and t.owner_id = ${ownerId}`).map((r) => r.id as string)) : new Set<string>();
  const touched = (o.touched ?? []).filter((x) => owned.has(x.id));
  const ids = touched.map((x) => x.id), whats = touched.map((x) => x.what.slice(0, 60));
  const now = o.stepId ? s`, step_id = ${o.stepId}, task_id = ${o.taskId ?? null}`
    : o.end ? s`, step_id = case when b.step_id = ${o.end} then null else b.step_id end`
    : o.taskId ? s`, task_id = ${o.taskId}, step_id = case when b.step_id is not null and exists(select 1 from steps x where x.id = b.step_id and x.task_id = ${o.taskId}) then b.step_id else null end`
    : s``;
  const rows = await s`update bridge_runs b set touched_at = now(),
    steps = b.steps || coalesce((select jsonb_object_agg(x.k, jsonb_build_object('first', coalesce(b.steps->x.k->>'first', ${at}::text), 'at', ${at}::text, 'what', x.w)) from unnest(${pgArr(ids)}::text[], ${pgArr(whats)}::text[]) as x(k, w)), '{}'::jsonb)${now}
    where b.id = ${runId} and b.owner_id = ${ownerId} and b.ended_at is null and b.stop_at is null returning b.id`;
  return rows.length > 0;
}
export async function runSteps(ownerId: string, runId: string): Promise<Record<string, RunStep>> {
  const [r] = await sql()`select steps from bridge_runs where id = ${runId} and owner_id = ${ownerId}`;
  return (r?.steps as Record<string, RunStep>) ?? {};
}
// agent zmienił krok (kartka, szkic, zamknięcie, fakty): kropka na kafelku, póki Piotr go nie otworzy
export async function markAgentSteps(ids: string[]): Promise<void> { if (ids.length) await sql()`update steps set agent_at = now() where id = any(${pgArr(ids)}::uuid[])`; }
export async function stepOpened(ownerId: string, taskId: string, stepId: string): Promise<void> {
  await sql()`update steps s set opened_at = now() from tasks t where t.id = s.task_id and s.id = ${stepId} and t.id = ${taskId} and t.owner_id = ${ownerId} and s.agent_at > coalesce(s.opened_at, '-infinity'::timestamptz)`;
}
export async function endBridgeRun(ownerId: string, id: string, outcome: string, note?: string, opts: { untouched?: boolean } = {}): Promise<boolean> {
  const rows = await sql()`update bridge_runs set ended_at = now(), touched_at = now(), outcome = ${outcome.slice(0, 20)}, note = coalesce(${note?.slice(0, 600) ?? null}, note) where id = ${id} and owner_id = ${ownerId} and ended_at is null returning id, started_at, kind, step_id, outcome, note, item, lock_task`;
  // „ostatnio: model · wysiłek” na krokach, których bieg dotknął (bieg z modelem od Task Hub)
  if (rows.length) await sql()`update steps s set last_run = jsonb_build_object('model', coalesce(b.model_used, b.model), 'effort', b.effort, 'at', now())
    from bridge_runs b where b.id = ${id} and b.model is not null and (s.id::text in (select jsonb_object_keys(b.steps)) or s.id = b.step_id)`;
  if (rows.length) await requeueRunChat(ownerId, rows[0]);   // wiadomości wzięte w tym biegu bez odpowiedzi wracają do kolejki
  await afterRuns(ownerId, rows, opts);
  return rows.length > 0;
}
export async function listBridgeRuns(ownerId: string, limit = 8): Promise<BridgeRun[]> {
  const rows = await sql()`select * from bridge_runs where owner_id = ${ownerId} order by started_at desc limit ${limit}`;
  return rows.map(rowToRun);
}
// --- mostek v2 (punkty wejścia /api/bridge): bieg po id i bieg wysyłki, który nic nie zaczął ---
export async function markBridgeRun(ownerId: string, id: string): Promise<void> { await sql()`update bridge_runs set mark_at = now() where id = ${id} and owner_id = ${ownerId} and ended_at is null`; }
// zamknięcie albo oddanie kroku w biegu (paczka 55): od tej chwili liczy się czas następnego kroku tej próby
export async function markRunClose(ownerId: string, id: string): Promise<void> { await sql()`update bridge_runs set close_at = now() where id = ${id} and owner_id = ${ownerId} and ended_at is null`; }
// sesja w chmurze nie ma biegu: ostatnie zamknięcie kroku wziętego w chmurze (paczka 55); kroki jednej sesji dzielą jej czas
export async function cloudCloseAt(ownerId: string): Promise<string | null> { const [r] = await sql()`select cloud_close_at from users where id = ${ownerId}`; return iso(r?.cloudCloseAt) ?? null; }
export async function markCloudClose(ownerId: string): Promise<void> { await sql()`update users set cloud_close_at = now() where id = ${ownerId}`; }
export async function getBridgeRun(ownerId: string, id: string): Promise<BridgeRun | null> {
  const [r] = await sql()`select * from bridge_runs where id = ${id} and owner_id = ${ownerId}`;
  return r ? rowToRun(r) : null;
}
// szkic zmienił stan między wyborem a startem biegu wysyłki (send_started_at się nie ustawił): bieg znika bez śladu, zgoda Piotra zostaje
export async function discardBridgeRun(ownerId: string, id: string): Promise<boolean> {
  const rows = await sql()`delete from bridge_runs where id = ${id} and owner_id = ${ownerId} and ended_at is null and kind = 'send' returning id`;
  if (rows.length) await revokeRunTokens(ownerId, id);
  return rows.length > 0;
}

// ---------- położenia na kanwie ----------
export async function setTaskPositions(ownerId: string, items: { id: string; x: number; y: number }[]): Promise<void> {
  for (const it of items) await sql()`update tasks set pos = ${sql().json({ x: Math.round(it.x), y: Math.round(it.y) })} where id = ${it.id} and owner_id = ${ownerId}`;
}
// ids: tylko te kafelki (paczka 34: kafelki wzięte do nowej grupy tracą zapisane położenie, żeby kanwa ułożyła grupę zwartym blokiem)
export async function clearTaskPositions(ownerId: string, ids?: string[]): Promise<void> {
  if (ids && !ids.length) return;
  await sql()`update tasks set pos = null where owner_id = ${ownerId} ${ids ? sql()`and id = any(${pgArr(ids)}::uuid[])` : sql()``}`;
}
// paczka 34: „pogrupuj” zastępuje wszystkie grupy na głównej kanwie (także pola „Pilne i szybkie”)
export async function deleteCanvasGroups(ownerId: string): Promise<number> {
  const rows = await sql()`delete from canvas_groups where owner_id = ${ownerId} and task_id is null returning id`;
  return rows.length;
}
export async function setStepPositions(ownerId: string, taskId: string, items: { id: string; x: number; y: number }[]): Promise<void> {
  for (const it of items) await sql()`update steps set pos = ${sql().json({ x: Math.round(it.x), y: Math.round(it.y) })} where id = ${it.id} and task_id = ${taskId} and task_id in (select id from tasks where owner_id = ${ownerId})`;
}
export async function clearStepPositions(ownerId: string, taskId: string): Promise<void> {
  await sql()`update steps set pos = null where task_id = ${taskId} and task_id in (select id from tasks where owner_id = ${ownerId})`;
}

// ---------- pytania agenta zadawane w aplikacji ----------
const rowToQuestion = (r: Row): Question => ({
  id: r.id as string, taskId: r.taskId as string, stepId: (r.stepId as string) ?? null, text: r.text as string,
  options: (r.options as Question["options"]) ?? [], recommended: r.recommended == null ? null : Number(r.recommended), why: (r.recommendedWhy as string) ?? null, answer: (r.answer as string) ?? null,
  askedAt: iso(r.askedAt) as string, answeredAt: iso(r.answeredAt), seenAt: iso(r.seenAt),
});
export async function listQuestions(ownerId: string, where: { taskId?: string; open?: boolean; answeredUnseen?: boolean } = {}): Promise<Question[]> {
  const rows = await sql()`select * from questions where owner_id = ${ownerId}
    ${where.taskId ? sql()`and task_id = ${where.taskId}` : sql()``}
    ${where.open ? sql()`and answered_at is null` : sql()``}
    ${where.answeredUnseen ? sql()`and answered_at is not null and seen_at is null` : sql()``}
    order by asked_at`;
  return rows.map(rowToQuestion);
}
export async function askQuestion(ownerId: string, q: { taskId: string; stepId?: string | null; text: string; options?: Question["options"]; recommended?: number | null; why?: string | null }): Promise<Question> {
  const [r] = await sql()`insert into questions (owner_id, task_id, step_id, text, options, recommended, recommended_why)
    values (${ownerId}, ${q.taskId}, ${q.stepId ?? null}, ${q.text.slice(0, 2000)}, ${sql().json((q.options ?? []).slice(0, 6) as never)}, ${q.recommended ?? null}, ${q.recommended != null && q.why ? q.why.slice(0, 300) : null}) returning *`;
  return rowToQuestion(r);
}
export async function answerQuestion(ownerId: string, id: string, answer: string): Promise<void> {
  await sql()`update questions set answer = ${answer.slice(0, 4000)}, answered_at = now(), seen_at = null where id = ${id} and owner_id = ${ownerId}`;
}
export async function markQuestionsSeen(ownerId: string, ids: string[]): Promise<void> {
  if (ids.length) await sql()`update questions set seen_at = now() where owner_id = ${ownerId} and id = any(${pgArr(ids)}::uuid[])`;
}
export async function deleteQuestion(ownerId: string, id: string): Promise<void> { await sql()`delete from questions where id = ${id} and owner_id = ${ownerId}`; }

// odpowiedź na blok "question" w panelu kroku (agent wbudowany albo konektor ułożył pytanie w blokach)
// odpowiedź na pytanie z kartki; zwraca treść pytania (null = nie ma takiego pytania), żeby odpowiedź poszła też do agenta.
// text: treść pytania z formularza; gdy pod indeksem jest co innego (kartka zmieniła się po wyświetleniu), odpowiedź trafia do pytania o tej treści
export async function answerBlockQuestion(stepId: string, index: number, answer: string, text?: string, picked?: string[]): Promise<string | null> {
  const [r] = await sql()`select blocks from steps where id = ${stepId}`;
  const p = r?.blocks ? Blocks.safeParse(r.blocks) : null; if (!p || !p.success) return null;
  const isQ = (x: Block | undefined): x is Extract<Block, { type: "question" }> => !!x && x.type === "question";
  let b: Block | undefined = p.data[index];
  if (!isQ(b) || (text && b.text !== text)) b = text ? p.data.find((x) => isQ(x) && x.text === text) : undefined;
  if (!isQ(b)) return null;
  b.answer = answer.slice(0, 2000); delete b.prev;
  // lista do zaznaczenia (paczka 69): zapisują się tylko pozycje, które są na liście
  if (picked) b.picked = picked.filter((l) => b!.type === "question" && b!.options.some((o) => o.label === l)).slice(0, 30); else delete b.picked;
  await sql()`update steps set blocks = ${sql().json(sanitizeBlocks(p.data) as never)} where id = ${stepId}`;   // treść szkicu bez zmian: zgoda zostaje
  return b.text;
}
// poprzednie wersje kartek (paczka 19): zlecenie na karcie zrobionego kroku, gdy wynik zastąpił klocki sprzed zamknięcia; tylko dla podanych kroków
export async function prevBlocksOf(stepIds: string[]): Promise<Map<string, Block[]>> {
  const out = new Map<string, Block[]>();
  if (!stepIds.length) return out;
  const rows = await sql()`select id, blocks_prev from steps where id in ${sql()(stepIds)} and blocks_prev is not null`;
  for (const r of rows) { const b = parseBlocks(r.blocksPrev); if (b) out.set(r.id as string, b); }
  return out;
}
// cofnięcie ostatniej zmiany kartki: poprzednia i obecna wersja zamieniają się miejscami (drugie cofnięcie przywraca zmianę).
// Cofnięcie nie wskrzesza zgody ani wysyłki: przywrócony szkic przechodzi przez tę samą kontrolę co każdy zapis.
export async function restorePrevBlocks(stepId: string): Promise<boolean> {
  const [r] = await sql()`select blocks, blocks_prev, approved_sig, status from steps where id = ${stepId} and blocks_prev is not null`;
  const prev = r ? parseBlocks(r.blocksPrev) : null;
  if (!r || !prev) return false;
  const approvedSig = (r.approvedSig as string) ?? null;
  const g = guardBlocks(stepId, { blocks: parseBlocks(r.blocks), approvedSig }, prev, false);
  const p: Row = { blocks: sql().json((approvedSig && !g.approved ? demote(g.blocks) : g.blocks) as never), blocks_prev: r.blocks == null ? null : sql().json(r.blocks as never), blocks_at: new Date() };
  if (approvedSig && !g.approved) {
    p.approved_at = null; p.approved_sig = null; p.send_started_at = null; p.approval = null;
    if (r.status === "handoff") { p.status = "draft"; p.prev_status = null; p.handoff_at = null; }
  }
  await sql()`update steps set ${sql()(p)} where id = ${stepId}`;
  return true;
}

// ---------- paczka 42: praca w Task Hub z jednego dnia (materiał do wpisów czasu) ----------
// Kroki zamknięte tego dnia albo z czasem Piotra zapisanym tego dnia (strefa Europe/Warsaw), w zadaniach projektów firm zawodowych
// (companies: nazwy firm, puste = wszystkie zawodowe). Pomija kroki ze szkicem-arkuszem (to same wpisy czasu, nie praca).
export async function dayWork(ownerId: string, day: string, companies: string[] = []): Promise<import("./day-work").DayWorkStep[]> {
  const want = companies.map((c) => c.trim().toLowerCase()).filter(Boolean);
  const rows = await sql()`
    select s.id, s.title, s.task_id, s.spent_sec, s.agent_sec, s.link, s.blocks, t.title as task_title, p.name as project, c.name as company,
      (select coalesce(json_agg(x.link), '[]'::json) from steps x where x.task_id = t.id and x.link is not null) as task_links
    from steps s join tasks t on t.id = s.task_id join projects p on p.id = t.project_id join companies c on c.id = p.company_id
    where t.owner_id = ${ownerId} and t.deleted_at is null and c.sphere = 'work'
      and (((s.done_at at time zone 'Europe/Warsaw')::date = ${day}::date) or (s.spent_sec > 0 and (s.spent_at at time zone 'Europe/Warsaw')::date = ${day}::date))
    order by s.done_at nulls last`;
  return rows
    .filter((r) => !want.length || want.includes(String(r.company).toLowerCase()))
    .filter((r) => !(Blocks.safeParse(r.blocks).data ?? []).some((b) => b.type === "draft" && b.sheet?.some((c) => c.kind === "date")))
    .map((r) => ({
      stepId: r.id as string, stepTitle: r.title as string, taskId: r.taskId as string, taskTitle: r.taskTitle as string,
      project: (r.project as string) ?? null, company: (r.company as string) ?? null, ownerSec: Number(r.spentSec ?? 0), agentSec: Number(r.agentSec ?? 0),
      link: (r.link as string) ?? null, taskLinks: (r.taskLinks as string[]) ?? [],
    }));
}

// paczka 69: zdarzenia Piotra z jednego dnia (strefa Europe/Warsaw) w zadaniach projektów firm zawodowych, do godzin pierwszej i ostatniej
// aktywności (dayActivity). Pomija zadania z krokami-arkuszami wpisów czasu (zatwierdzanie wpisów to rozliczanie, nie praca).
export async function dayActivityEvents(ownerId: string, day: string, companies: string[] = []): Promise<import("./day-work").ActivityEvent[]> {
  const want = companies.map((c) => c.trim().toLowerCase()).filter(Boolean);
  const rows = await sql()`
    select e.kind, e.at, e.task_id, t.title as task_title, c.name as company from (
      select 'message' as kind, created_at as at, task_id from chat_messages where owner_id = ${ownerId} and role = 'user' and task_id is not null
      union all
      select 'answer', answered_at, task_id from questions where owner_id = ${ownerId} and answered_at is not null
      union all
      select 'approval', (approval->>'at')::timestamptz, task_id from steps where approval->>'by' = 'owner' and approval->>'at' is not null
      union all
      select 'close', done_at, task_id from steps where done_by = 'owner' and done_at is not null
      union all
      select 'time', spent_at, task_id from steps where spent_sec > 0 and spent_at is not null
    ) e join tasks t on t.id = e.task_id join projects p on p.id = t.project_id join companies c on c.id = p.company_id
    where t.owner_id = ${ownerId} and t.deleted_at is null and c.sphere = 'work' and (e.at at time zone 'Europe/Warsaw')::date = ${day}::date
    order by e.at`;
  const hit = rows.filter((r) => !want.length || want.includes(String(r.company).toLowerCase()));
  const ids = [...new Set(hit.map((r) => r.taskId as string))];
  const sheetTasks = new Set<string>();
  if (ids.length) for (const s of await sql()`select task_id, blocks from steps where task_id in ${sql()(ids)} and blocks is not null`)
    if ((Blocks.safeParse(s.blocks).data ?? []).some((b) => b.type === "draft" && b.sheet?.some((c) => c.kind === "date"))) sheetTasks.add(s.taskId as string);
  return hit.filter((r) => !sheetTasks.has(r.taskId as string))
    .map((r) => ({ kind: r.kind as import("./day-work").ActivityKind, at: iso(r.at) as string, taskId: r.taskId as string, taskTitle: r.taskTitle as string }));
}
