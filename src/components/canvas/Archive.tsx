"use client";
// Paczka 87 pkt 2 (zadanie „Archiwum w formie kanwy”, wariant A „Samo przy przewijaniu”): Archiwum pokazuje zadania tymi samymi
// kafelkami co kanwa, pogrupowane dniami od najnowszych. Ukończone przychodzą porcjami po 7 dni: następna porcja wczytuje się sama,
// gdy dół listy zbliża się do ekranu (900 px zapasu). Szukanie pyta bazę. Kosz (najwyżej 30 dni) wczytuje się w całości po otwarciu zakładki.
// Zero pracy w tle: żadnego odpytywania, tylko przewijanie, szukanie i kliknięcia.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TaskTileView } from "./Board";
import { plural } from "./ui";
import { archivePageAction, archiveTileAction, purgeTaskAction, reopenLast, restoreTask, trashPageAction } from "@/app/actions";
import { closedAt, groupDays, type ArchTile } from "@/lib/canvas/archive";
import { fmtMin } from "@/lib/time";

export type ArchTab = "done" | "trash";
const MARGIN = "900px";

export function Archive({ tab, onTab, counts, trashDays, q, focus, onFocused, onOpen, run }: {
  tab: ArchTab; onTab: (t: ArchTab) => void; counts: { done: number; trash: number }; trashDays: number; q: string;
  focus: string | null; onFocused: () => void; onOpen: (id: string) => void; run: (fn: () => Promise<unknown>, ok?: string) => void;
}) {
  const [items, setItems] = useState<ArchTile[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [end, setEnd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pinned, setPinned] = useState<ArchTile | null>(null);   // wynik szukania spoza wczytanych porcji
  const [purgeId, setPurgeId] = useState<string | null>(null);
  const [term, setTerm] = useState(q.trim());
  const gen = useRef(0);   // nowa zakładka albo nowe szukanie unieważnia porcje w drodze
  const rootRef = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);

  // szukanie z opóźnieniem 250 ms, żeby każda litera nie była zapytaniem
  useEffect(() => { const t = setTimeout(() => setTerm(q.trim()), 250); return () => clearTimeout(t); }, [q]);

  const load = useCallback(async (reset: boolean, cursor: string | null) => {
    const g = reset ? ++gen.current : gen.current;
    setBusy(true);
    try {
      const page = tab === "trash" ? await trashPageAction() : await archivePageAction(cursor, term);
      if (g !== gen.current) return;
      setItems((old) => (reset ? page.items : [...old, ...page.items.filter((x) => !old.some((o) => o.tile.id === x.tile.id))]));
      setNext(page.next); setEnd(!page.next);
    } finally { if (g === gen.current) setBusy(false); }
  }, [tab, term]);

  useEffect(() => { setItems([]); setNext(null); setEnd(false); load(true, null); }, [load]);

  // obserwator przy dole listy: kolejna porcja, gdy zostało mniej niż 900 px do końca
  useEffect(() => {
    const el = sentinel.current; if (!el || end || busy || tab === "trash") return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) load(false, next); }, { root: rootRef.current, rootMargin: `0px 0px ${MARGIN} 0px` });
    io.observe(el); return () => io.disconnect();
  }, [end, busy, next, tab, load]);

  // wynik szukajki: kafelek wczytany = przewiń i podświetl; jeszcze nie = przypięty na górze
  useEffect(() => {
    if (!focus) return;
    if (items.some((x) => x.tile.id === focus)) {
      setPinned(null);
      const el = document.getElementById("arch-" + focus); if (!el) return;
      el.scrollIntoView({ block: "center" }); el.classList.add("hl");
      const t = setTimeout(() => { el.classList.remove("hl"); onFocused(); }, 3000); return () => clearTimeout(t);
    }
    if (busy) return;
    let live = true;
    archiveTileAction(focus).then((x) => { if (live) { setPinned(x); onFocused(); } });
    return () => { live = false; };
  }, [focus, items, busy]);   // eslint-disable-line react-hooks/exhaustive-deps

  const drop = (id: string) => { setItems((xs) => xs.filter((x) => x.tile.id !== id)); setPinned((p) => (p?.tile.id === id ? null : p)); };
  const days = useMemo(() => groupDays(items), [items]);

  const tileOf = (x: ArchTile) => {
    const t = x.tile;
    return (
      <div key={t.id} id={"arch-" + t.id} role="button" tabIndex={0} aria-label={"Otwórz zadanie " + t.title}
        className={"node task lk lk-" + t.look.key + (t.simple ? " simple" : "") + " pj-" + (t.project ? Math.abs(t.project.color) % 7 : "none") + " arch-tile" + (tab === "trash" ? " in-trash" : "")}
        onClick={(e) => { if (!(e.target as HTMLElement).closest(".a-acts")) onOpen(t.id); }}
        onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) onOpen(t.id); }}>
        <TaskTileView t={t} />
        <span className="a-when" title={tab === "trash" ? `Przeniesione do kosza o ${closedAt(x.at)}` : "Ukończone"}>{tab === "trash" && x.note ? x.note : closedAt(x.at)}</span>
        <span className="a-acts">
          {tab === "done" ? (
            <button className="btn" type="button" onClick={() => { drop(t.id); run(() => reopenLast(t.id), "Otwarto ponownie"); }}>Otwórz ponownie</button>
          ) : purgeId === t.id ? (
            <><button className="btn danger" type="button" onClick={() => { setPurgeId(null); drop(t.id); run(() => purgeTaskAction(t.id), "Usunięto na zawsze"); }}>Tak, usuń</button>
              <button className="btn" type="button" onClick={() => setPurgeId(null)}>Anuluj</button></>
          ) : (
            <><button className="btn" type="button" onClick={() => { drop(t.id); run(() => restoreTask(t.id), "Przywrócono"); }}>Przywróć</button>
              <button className="btn danger" type="button" onClick={() => setPurgeId(t.id)}>Usuń na zawsze</button></>
          )}
        </span>
      </div>
    );
  };

  return (
    <div className="listview wide archview" aria-label="Archiwum" ref={rootRef}>
      <div className="arch-head">
        <div className="arch-tabs">
          <button className={"seg" + (tab === "done" ? " on" : "")} type="button" onClick={() => onTab("done")}>Ukończone ({counts.done})</button>
          <button className={"seg" + (tab === "trash" ? " on" : "")} type="button" onClick={() => onTab("trash")}>Kosz ({counts.trash})</button>
        </div>
        <p>{tab === "done" ? (term ? `Szukam w całym archiwum: „${term}”.` : "Ukończone zadania zostają tu na zawsze; agent dostaje ich notatki jako kontekst. Przewijaj w dół, żeby zobaczyć starsze dni.")
          : `Zadania w koszu znikają po ${trashDays} dniach; agenci ich nie widzą.`}</p>
      </div>
      {pinned && !items.some((x) => x.tile.id === pinned.tile.id) ? (
        <section className="a-day">
          <h2 className="a-dhead">Znalezione<span>{pinned.at ? `zamknięte ${new Date(pinned.at).toLocaleDateString("pl-PL", { timeZone: "Europe/Warsaw", day: "numeric", month: "long", year: "numeric" })}` : ""}</span></h2>
          <div className="a-tiles">{tileOf(pinned)}</div>
        </section>
      ) : null}
      {days.map((d) => (
        <section key={d.key} className="a-day">
          <h2 className="a-dhead">{d.title}<span>{d.items.length} {plural(d.items.length, "zadanie", "zadania", "zadań")}{d.spent ? ` · ${fmtMin(d.spent)}` : ""}</span></h2>
          <div className="a-tiles">{d.items.map(tileOf)}</div>
        </section>
      ))}
      {busy ? <div className="a-tiles a-more" aria-hidden="true">{[0, 1, 2, 3].map((i) => <div key={i} className="a-skel" />)}</div> : null}
      {!busy && !items.length ? <p className="sub a-empty">{term ? "Nic nie pasuje." : tab === "trash" ? "Kosz jest pusty." : "Pusto."}</p> : null}
      {!busy && end && items.length && tab === "done" ? <p className="sub a-empty">{term ? "To wszystkie trafienia." : "To najstarsze ukończone zadania."}</p> : null}
      <div ref={sentinel} className="a-sentinel" />
    </div>
  );
}
