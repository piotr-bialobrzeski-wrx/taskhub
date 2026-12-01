// Paczka 75: kilka biegów mostka naraz. Każdy bieg nowej aplikacji na Macu bierze jedną pozycję kolejki i blokuje
// jej krok albo całe zadanie; dwa biegi nigdy nie piszą w tym samym kroku. Kroki czekają na siebie tylko przez strzałki
// na kanwie zadania (dependsOn): krok, do którego prowadzi strzałka, w ogóle nie wchodzi do kolejki, póki tamten nie jest zrobiony.
import type { BridgeRun, BridgeStatus } from "./repo";

// key: pozycja kolejki; taskId: zadanie (null = wiadomość z głównej kanwy); stepId: krok, null przy zadaniu = całe zadanie.
// Bieg starej aplikacji nie ma pozycji (key null): blokuje wszystko, tak jak dotąd jeden bieg naraz.
export type Claim = { key: string | null; taskId: string | null; stepId: string | null };

export const PAR_DEFAULT = 5;
export const PAR_MAX = 10;
// liczba biegów naraz z aplikacji (0.1.29+); bez niej (stara aplikacja) null = jeden bieg i nic obok
export function parOf(v: unknown): number | null {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, PAR_MAX) : null;
}

export function conflicts(a: Claim, b: Claim): boolean {
  if (a.key === null || b.key === null) return true;
  if (a.key === b.key) return true;
  if (!a.taskId || !b.taskId || a.taskId !== b.taskId) return false;
  if (!a.stepId || !b.stepId) return true;   // rozpisanie, wiadomość do całego zadania: nic innego w tym zadaniu naraz
  return a.stepId === b.stepId;
}

export const claimOfRun = (r: Pick<BridgeRun, "item" | "lockTask" | "lockStep">): Claim => ({ key: r.item ?? null, taskId: r.lockTask ?? null, stepId: r.lockStep ?? null });
export const sendClaim = (taskId: string, stepId: string): Claim => ({ key: `send:${stepId}`, taskId, stepId });

// pozycje, które da się wziąć teraz: nie kolidują z otwartymi biegami i nie zostały zatrzymane przez Piotra przed chwilą
export function freeItems<T extends Claim>(items: T[], open: Claim[], stopped: Set<string> = new Set()): T[] {
  return items.filter((it) => it.key && !stopped.has(it.key) && !open.some((o) => conflicts(it, o)));
}

// otwarte biegi (bez zatrzymanych w Task Hub)
export const openRuns = (st: Pick<BridgeStatus, "runs">): BridgeRun[] => (st.runs ?? []).filter((r) => !r.endedAt && !r.stopAt);
const onTask = (r: BridgeRun, taskId: string) => r.taskId === taskId || r.lockTask === taskId;
// liczba biegów naraz, którą zgłosiła aplikacja na Macu (puls); stara aplikacja = 1
export const parOfMeta = (meta: Record<string, unknown> | null | undefined): number => parOf(meta?.par) ?? 1;

// bieg ważny dla tego miejsca: bieg w tym zadaniu (taskId null = wiadomość z głównej kanwy); gdy takiego nie ma, a mostek ma wolne
// miejsce, nic (praca ruszy od razu, nie „po innej pracy”); gdy wszystkie miejsca zajęte, pierwszy bieg (na niego się czeka)
export function runFor(st: Pick<BridgeStatus, "runs" | "meta">, taskId: string | null): BridgeRun | null {
  const open = openRuns(st);
  const here = taskId ? open.find((r) => onTask(r, taskId)) : open.find((r) => r.item === "chat:canvas");
  if (here) return here;
  const par = parOfMeta(st.meta);
  if (par > 1 && open.length < par) return null;
  return open[0] ?? null;
}
// bieg, który dotyka kroku (krok „teraz”, dotknięty albo zablokowany przez bieg); inaczej bieg tego zadania
export function runForStep(runs: BridgeRun[], taskId: string, stepId: string): BridgeRun | null {
  return runs.find((r) => r.stepId === stepId) ?? runs.find((r) => r.lockStep === stepId) ?? runs.find((r) => !!r.steps?.[stepId] && onTask(r, taskId)) ?? runs.find((r) => onTask(r, taskId)) ?? null;
}
