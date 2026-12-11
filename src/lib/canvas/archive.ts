// Paczka 87 pkt 2 (Archiwum jako kanwa, wariant A „Samo przy przewijaniu”): kafelki archiwum = te same kafelki co na kanwie,
// pogrupowane dniami (czas polski), z godziną zamknięcia w rogu. Typy i grupowanie są wspólne dla serwera i przeglądarki.
import type { TaskTile } from "@/components/canvas/ui";
import { dayKey, fmtTime, TZ } from "../clock";

export type ArchTile = { tile: TaskTile; at: string; spent: number; note: string | null };
export type ArchPage = { items: ArchTile[]; next: string | null };
export type ArchDay = { key: string; title: string; items: ArchTile[]; spent: number };

// „Dziś”, „Wczoraj”, „Piątek, 20 listopada” (rok tylko, gdy inny niż bieżący)
export function dayTitle(key: string, now: Date = new Date()): string {
  const today = dayKey(now), yesterday = dayKey(new Date(now.getTime() - 864e5));
  if (key === today) return "Dziś";
  if (key === yesterday) return "Wczoraj";
  const d = new Date(key + "T12:00:00Z");
  const sameYear = key.slice(0, 4) === today.slice(0, 4);
  const s = d.toLocaleDateString("pl-PL", { timeZone: TZ, weekday: "long", day: "numeric", month: "long", ...(sameYear ? {} : { year: "numeric" }) });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// kafelki już ułożone od najnowszych; kolejne porcje doklejane na koniec, więc dzień rozcięty między porcjami skleja się w jeden
export function groupDays(items: ArchTile[], now: Date = new Date()): ArchDay[] {
  const out: ArchDay[] = [];
  for (const it of items) {
    const key = dayKey(it.at);
    let d = out[out.length - 1];
    if (!d || d.key !== key) { d = { key, title: dayTitle(key, now), items: [], spent: 0 }; out.push(d); }
    d.items.push(it); d.spent += it.spent;
  }
  return out;
}

export const closedAt = (iso: string) => fmtTime(iso);
