// Wykonawcy (paczka 40, od paczki 84 włączniki zamiast przełącznika, zadanie „Podłączenie GPT Codex do Task Hub”): pigułka „Agent” w prawym górnym rogu przełącza,
// kto robi pracę mostka na Macu: Claude (Claude Code) albo GPT (Codex CLI). Oba na subskrypcji Piotra, każdy zalogowany u siebie,
// więc przełączenie niczego nie wylogowuje: to tylko zwrotnica, do kogo idzie następny bieg.
// Nazwy modeli GPT są danymi (users.settings.gptModel, puste = domyślny model Codex), nie kodem.
// Do Codex idzie tylko praca, którą da się zrobić samym konektorem Task Hub (wiadomości, rozpisanie, odpowiedzi, tytuły, dokument, research).
// Kroki z aplikacjami z konta Claude (Slack, Gmail, ClickUp, Figma…), z kodem i z plikami na Macu oraz krok z modelem wybranym na karcie zostają przy Claude.
import type { Choice } from "./models";
import { AGENTS, agentKey, type AgentKey } from "@/lib/schema";

// Paczka 84: zamiast przełącznika każdy agent ma włącznik (users.settings.agents). Domyślnie wszystko robi Claude;
// GPT i agent lokalny tylko wtedy, gdy Piotr o to poprosi (zadanie albo krok ma agent) i gdy ich włącznik jest włączony.
export type AgentsOn = Record<AgentKey, boolean>;
export const AGENTS_DEFAULT: AgentsOn = { claude: true, gpt: true, local: false };
export function agentsOf(settings: Record<string, unknown> | null | undefined): AgentsOn {
  const a = (settings?.agents ?? {}) as Record<string, unknown>;
  return Object.fromEntries(AGENTS.map((k) => [k, typeof a[k] === "boolean" ? (a[k] as boolean) : AGENTS_DEFAULT[k]])) as AgentsOn;
}
// kto robi: prośba kroku, potem zadania, inaczej Claude
export const wantedAgent = (step: { agent?: string | null } | null | undefined, task: { agent?: string | null } | null | undefined): AgentKey =>
  agentKey(step?.agent) ?? agentKey(task?.agent) ?? "claude";
// kto zrobi naprawdę: GPT i lokalny mają tylko Task Hub, więc krok z aplikacją, kodem, plikiem albo oddany z braku konektora robi Claude (paczka 77)
export function doerOf(want: AgentKey, step?: { tool: string; modelPick?: string | null; need?: { kind: string } | null } | null): AgentKey {
  if (want === "claude" || !step) return want;
  return gptCanStep(step) && step.need?.kind !== "claude" ? want : "claude";
}
// agent z modelu biegu: „gpt:…” = GPT, „local:…” = lokalny, reszta = Claude
export function agentOfModel(m: string | null | undefined): AgentKey { return isGptModel(m) ? "gpt" : isLocalModel(m) ? "local" : "claude"; }

// model GPT z ustawień: te same znaki co nazwa modelu Claude; puste = Codex wybiera sam
const GPT_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._\-]{0,63}$/;
export const gptModelOf = (settings: Record<string, unknown> | null | undefined): string => {
  const m = typeof settings?.gptModel === "string" ? settings.gptModel.trim() : "";
  return GPT_MODEL_RE.test(m) ? m : "";
};

// stan Codex zgłaszany przez mostek (aplikacja na Maca 0.1.20+): ready = zainstalowany i zalogowany kontem ChatGPT
export type CodexState = "ready" | "auth" | "missing" | "unknown";
export const codexStateOf = (meta: Record<string, unknown> | null | undefined): CodexState => {
  const v = meta?.codex;
  return v === "ready" || v === "auth" || v === "missing" ? v : "unknown";
};
// paczka 84: stan agenta lokalnego (aplikacja na Maca 0.1.32+): ready = Ollama działa i ma model, missing = nie ma Ollamy albo modelu
export type LocalState = "ready" | "missing" | "unknown";
export const localStateOf = (meta: Record<string, unknown> | null | undefined): LocalState => {
  const v = meta?.local;
  return v === "ready" || v === "missing" ? v : "unknown";
};
// czy Mac może teraz uruchomić tego agenta (Claude zawsze, gdy mostek żyje)
export function agentReady(k: AgentKey, meta: Record<string, unknown> | null | undefined): boolean {
  if (k === "gpt") return codexStateOf(meta) === "ready";
  if (k === "local") return codexStateOf(meta) !== "missing" && codexStateOf(meta) !== "unknown" && localStateOf(meta) === "ready";
  return true;
}
// model lokalny z ustawień (nazwa z Ollamy, np. gpt-oss:20b); dwukropek dozwolony
const LOCAL_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:\-]{0,63}$/;
export const LOCAL_MODEL_DEFAULT = "gpt-oss:20b";
export const localModelOf = (settings: Record<string, unknown> | null | undefined): string => {
  const m = typeof settings?.localModel === "string" ? settings.localModel.trim() : "";
  return LOCAL_MODEL_RE.test(m) ? m : LOCAL_MODEL_DEFAULT;
};

// narzędzia kroków, które Codex zrobi samym konektorem Task Hub i wyszukiwarką
const GPT_TOOLS = new Set(["claude", "claudeapp", "browser", "www", "web", "research"]);
export const gptCanStep = (s: { tool: string; modelPick?: string | null }): boolean => GPT_TOOLS.has(s.tool) && !s.modelPick;

// prefiks modelu biegu GPT: w biegu, w limitach i w grupie pracy model GPT nie myli się z modelem Claude o tej samej nazwie
export const GPT_PREFIX = "gpt:";
export const LOCAL_PREFIX = "local:";
export const isGptModel = (m: string | null | undefined): boolean => !!m && m.startsWith(GPT_PREFIX);
export const isLocalModel = (m: string | null | undefined): boolean => !!m && m.startsWith(LOCAL_PREFIX);
export const gptModelName = (m: string): string => (isGptModel(m) ? m.slice(GPT_PREFIX.length) : isLocalModel(m) ? m.slice(LOCAL_PREFIX.length) : m);

// grupa pracy dla Codex: wysiłek z poziomu kroku (gdy jest dobór modeli), bez modelu zapasowego (Codex nie przełącza modeli w biegu)
export function gptChoice(base: Choice | null, model: string): Choice {
  const effort = base?.effort ?? "medium";
  const m = GPT_PREFIX + model;
  return { level: base?.level ?? "analysis", model: m, effort, fallback: "", picked: false, key: `${m}|${effort}`, runner: "gpt" };
}
// grupa pracy agenta lokalnego (Codex z modelem z Ollamy, --oss): jeden model, wysiłek z poziomu
export function localChoice(base: Choice | null, model: string): Choice {
  const effort = base?.effort ?? "medium";
  const m = LOCAL_PREFIX + model;
  return { level: base?.level ?? "analysis", model: m, effort, fallback: "", picked: false, key: `${m}|${effort}`, runner: "local" };
}
// grupa pracy wybranego agenta (Claude: bez zmian)
export function choiceFor(k: AgentKey, base: Choice | null, settings: Record<string, unknown>): Choice | null {
  return k === "gpt" ? gptChoice(base, gptModelOf(settings)) : k === "local" ? localChoice(base, localModelOf(settings)) : base;
}

// wysiłek Codex (model_reasoning_effort): low, medium, high; wyższe stopnie Claude'a to high
export const codexEffort = (e: string | null | undefined): "low" | "medium" | "high" => (e === "low" ? "low" : e === "medium" ? "medium" : e ? "high" : "medium");

// narzędzia konektora Task Hub, których Codex w biegu pracy nie dostaje (disabled_tools): kroki „Zleć w projekcie” bierze tylko wątek w chmurze.
// Inne konektory (Slack, Gmail, ClickUp) Codex w ogóle nie dostaje, więc nie ma czym wysłać; wysyłki robi osobny bieg Claude'a po zgodzie Piotra
export const CODEX_DISABLED_TOOLS = ["cloud_work", "take_cloud_step"];

// Paczka 84: pigułka agentów w górnym pasku. on = włącznik Piotra, busy = ile biegów tego agenta pracuje teraz na Macu,
// ready = czy Mac może go uruchomić (Codex zalogowany, Ollama z modelem); alive = mostek odzywa się
export type AgentBar = { on: AgentsOn; busy: Record<AgentKey, number>; ready: Record<AgentKey, boolean>; alive: boolean };
export function agentBarOf(settings: Record<string, unknown> | null | undefined, st: { alive: boolean; meta: Record<string, unknown> | null; runs: { model?: string | null; kind?: string }[] }): AgentBar {
  const busy = Object.fromEntries(AGENTS.map((k) => [k, 0])) as Record<AgentKey, number>;
  for (const r of st.runs) busy[agentOfModel(r.model)]++;
  const ready = Object.fromEntries(AGENTS.map((k) => [k, st.alive && agentReady(k, st.meta)])) as Record<AgentKey, boolean>;
  return { on: agentsOf(settings), busy, ready, alive: st.alive };
}
