"use client";
// Poziom 1: wszystkie zadania jako kafelki na kanwie (albo lista), pasek-pigułka, menu pod logo, zaznaczanie zbiorcze, archiwum, projekty, dok czatu.
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { Canvas, type CanvasApi, type CanvasGroup, type CanvasItem } from "./Canvas";
import { GHEAD, GPAD, TASK_SIZE } from "@/lib/canvas/layout";
import { DueChip, Icon, LookTag, PlanStrip, PrioPill, ToolIcon, GCOL, plural, projColor, toolColor, type CompanyRow, type GroupVM, type ProjTask, type ProjectRow, type TaskTile } from "./ui";
import { AgentFeed, Dock, Namer, PrioPicker, ProjectPicker, TileMenu, Toast, useToast } from "./widgets";
import { msgCount } from "@/lib/auto";
import type { FeedItem, WorkBubble } from "@/lib/feed";
import type { AgentQueue } from "@/lib/agent/work";
import { QueuePanel } from "./Queue";
import { appClass, type ChatMode } from "@/lib/chat-side";
import { AddButton, AgentPill, BackPill, BrandButton, MakePill, ViewPill, useFitBar, useView } from "./pills";
import type { AgentBar } from "@/lib/agent/runner";
import { SearchPill } from "./SearchPill";
import { Draw } from "./Draw";
import { Review } from "./Review";
import { Projects, type ProjectPatch } from "./Projects";
import { matches, tokens, type Screen, type SearchItem } from "@/lib/search-core";
import { isPreset, presetName, type PresetKey } from "@/lib/canvas/presets";
import { autoLayout, batchTasks, chat, createCompanyAction, createGroupAction, createProjectAction, createTaskQuick, deleteGroupAction, linkTasks, logout, removeCompany, removeProject, restoreLayout, queueNext, stopWork, saveTaskPositions, withdrawMessages, updateCompanyAction, updateGroupAction, updateProjectAction } from "@/app/actions";
import { Activity } from "@/components/Activity";
import { Archive } from "./Archive";

// parametry z adresu, którymi szukajka z innych ekranów otwiera właściwy widok (/?view=projects&p=…, /?view=done&t=…, /?focus=…)
export type BoardInitial = { view?: string; p?: string; t?: string; focus?: string };
export type BoardProps = {
  tasks: TaskTile[]; groups: GroupVM[]; projects: ProjectRow[]; companies: CompanyRow[]; projTasks: ProjTask[]; index: SearchItem[]; initial: BoardInitial;
  aiOn: boolean; agents: AgentBar; feed: FeedItem[];
  work?: WorkBubble | null;   // dymek pracy: wiadomość z kanwy czeka na Claude albo Claude ją robi (paczka 29)
  agentQueue: AgentQueue;   // kolejka agenta w lewym dolnym rogu (paczka 18)
  archive: { done: number; trash: number; trashDays: number };   // paczka 87 pkt 2: same liczby, kafelki Archiwum przychodzą porcjami
};
type LayoutSnap = { items: { id: string; x: number; y: number }[]; groups: { id: string; x: number; y: number; w: number; h: number; auto: boolean; name: string; color: number; members: string[]; lane: string | null }[] };
const UNDO_MS = 8000;   // tyle „Cofnij” zostaje po „Ułóż”

export function TaskTileView({ t }: { t: TaskTile }) {
  // przy dwóch i więcej plakietkach licznik skraca się do „zrobione/wszystkie”, żeby nic nie było ucięte
  const badges = (t.drafts ? 1 : 0) + (t.handed ? 1 : 0) + (t.questions ? 1 : 0) + (t.pending ? 1 : 0);
  // paczka 39, wersja A: licznik „4/7 kroków” pogrubiony, czas obok drobniej; przy plakietkach (szkice, w Claude, pytania) zostaje samo „4/7”
  const cnt = !t.progress.all || t.simple ? <span className="cnt-n">{t.estText}</span>
    : <><span className="cnt-n">{t.progress.done}/{t.progress.all}{badges ? "" : " " + plural(t.progress.all, "krok", "kroki", "kroków")}</span>{badges ? null : <small>{t.estText}</small>}</>;
  // paczka 34, wariant C: górna linia = narzędzie, projekt i etykieta stanu w rogu; paczka 39, wersja A: na dole plakietka priorytetu, termin i licznik,
  // pod nimi pasek kroków na całą szerokość
  return (
    <>
      <span className="t-top">
        <span className="t-ico" style={{ ["--c" as string]: toolColor(t.tool) }}><ToolIcon tool={t.tool} size={14} /></span>
        {t.project ? <span className="proj-tag" style={{ ["--c" as string]: projColor(t.project.color) }}><span>{t.project.name}</span></span> : null}
        <LookTag look={t.look} />
      </span>
      <span className="t-head">
        <span className="n-title">{t.title}</span>
        {t.summary ? <span className={"t-sum" + (t.state === "done" ? " done" : "")}>{t.summary}</span> : null}
      </span>
      <span className="t-row">
        <PrioPill base={t.base} eff={t.eff} why={t.why} tile />
        {t.due ? <DueChip due={t.due} /> : null}
        {t.activity ? (
          <span className="t-rt"><Activity text={t.activity.text} detail={t.activity.detail} since={t.activity.since} who={t.activity.who ?? "Claude"} /></span>
        ) : (
          <span className="t-rt">
            <span className="cnt cnt-a" title={`Kroki ${t.progress.done}/${t.progress.all} · ${t.estText}`}>{cnt}</span>
            {t.drafts ? <span className="st draft" title={`${t.drafts} do zatwierdzenia`}>{t.drafts} szkic{t.drafts === 1 ? "" : t.drafts < 5 ? "e" : "ów"}</span> : null}
            {t.handed ? <span className="st handoff" title={`${t.handed} w Claude`}>{t.handed} w Claude</span> : null}
            {t.questions ? <span className="st draft" style={{ display: "inline-flex", gap: 3 }} title="Pytania od agenta czekają na Twoją odpowiedź"><Icon k="question" size={12} sw={1.8} />{t.questions}</span> : null}
            {t.pending ? <span className="st handoff" title="Twoje wiadomości w zadaniu czekają na odpowiedź agenta">{msgCount(t.pending)}</span> : null}
          </span>
        )}
      </span>
      {t.plan.length && !t.simple && t.plan.length <= 12 ? <span className="t-row"><PlanStrip plan={t.plan} /></span> : null}
    </>
  );
}

// pasek zaznaczonej grupy: kolor, nazwa, zaznacz kafelki, rozgrupuj
export function GroupBar({ g, onColor, onRename, onSelectMembers, onUngroup, onClear }: { g: GroupVM; onColor: (c: number) => void; onRename: () => void; onSelectMembers: () => void; onUngroup: () => void; onClear: () => void }) {
  return (
    <div className="selbar glass" role="toolbar" aria-label="Grupa">
      <span className="rb-t">Grupa <b>{g.name}</b></span><span className="dv" />
      {GCOL.map((c, i) => <button key={i} type="button" className={"gdot" + (g.color % GCOL.length === i ? " on" : "")} style={{ ["--g" as string]: c }} aria-label={"Kolor " + (i + 1)} onClick={() => onColor(i)} />)}
      <span className="dv" />
      <button className="btn" type="button" onClick={onRename}>Zmień nazwę</button>
      <button className="btn" type="button" disabled={!g.members.length} onClick={onSelectMembers}>Zaznacz kafelki</button>
      <button className="btn danger" type="button" title="Usuwa tylko prostokąt, kafelki zostają" onClick={onUngroup}>Rozgrupuj</button>
      <button className="icobtn end" type="button" aria-label="Odznacz grupę" onClick={onClear}><Icon k="x" size={12} sw={2} /></button>
    </div>
  );
}

// „Ułóż” zapamiętuje układ sprzed ułożenia; „Cofnij” (przez kilka sekund) go przywraca. Wspólne dla obu poziomów kanwy.
export function useUndoLayout(run: (fn: () => Promise<unknown>, ok?: string) => void) {
  const [snap, setSnap] = useState<LayoutSnap | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const remember = (s: LayoutSnap) => { setSnap(s); clearTimeout(timer.current); timer.current = window.setTimeout(() => setSnap(null), UNDO_MS); };
  const undo = (taskId: string | null) => { const s = snap; if (!s) return; setSnap(null); clearTimeout(timer.current); run(() => restoreLayout(taskId, s.items, s.groups), "Przywrócono poprzedni układ"); };
  return { canUndo: !!snap, remember, undo };
}
export function layoutSnapshot(api: CanvasApi | null, ids: string[], groups: GroupVM[]): LayoutSnap {
  const P = api?.positions() ?? {}, R = api?.groupRects() ?? {};
  return {
    items: ids.filter((k) => P[k]).map((k) => ({ id: k, x: Math.round(P[k].x), y: Math.round(P[k].y) })),
    groups: groups.filter((g) => R[g.id]).map((g) => ({ id: g.id, x: Math.round(R[g.id].x), y: Math.round(R[g.id].y), w: Math.round(R[g.id].w), h: Math.round(R[g.id].h), auto: g.auto, name: g.name, color: g.color, members: g.members, lane: g.lane ?? null })),
  };
}

// paczka 88 (jak w prototypie BR Tasks): kafelek świeżo ukończonego zadania zmniejsza się i leci łukiem do przycisku Archiwum, który podskakuje.
// Każde zadanie leci raz (pamięć karty przeglądarki); gdy kanwy nie widać albo ktoś woli mniej ruchu, kafelek po prostu znika.
function useFlyToArchive(all: TaskTile[], target: RefObject<HTMLButtonElement | null>): Set<string> {
  const [gone, setGone] = useState<Set<string>>(new Set());
  const ids = all.filter((t) => t.leaving).map((t) => t.id).join(",");
  useEffect(() => {
    const todo = ids.split(",").filter((id) => id && !gone.has(id));
    if (!todo.length) return;
    let seen: string[] = [];
    try { seen = JSON.parse(sessionStorage.getItem("th-flown") ?? "[]"); } catch { /* brak storage */ }
    const remember = () => { try { sessionStorage.setItem("th-flown", JSON.stringify([...new Set([...seen, ...todo])].slice(-200))); } catch { /* brak storage */ } };
    const finish = () => setGone((g) => new Set([...g, ...todo]));
    const pulse = () => target.current?.animate([{ transform: "scale(1)" }, { transform: "scale(1.25)" }, { transform: "scale(1)" }], { duration: 420, easing: "cubic-bezier(.2,.8,.2,1.4)" });
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => {
      const tgt = target.current?.getBoundingClientRect();
      let flew = 0;
      for (const id of todo) {
        if (seen.includes(id)) continue;
        const el = document.querySelector<HTMLElement>(`.node[data-id="${CSS.escape(id)}"]`);
        const r = el?.getBoundingClientRect();
        if (still || !el || !tgt || !r || !r.width || r.bottom < 0 || r.top > innerHeight || !el.parentElement) continue;
        // klon w tej samej warstwie kanwy (te same style); przesunięcie liczone na ekranie i przeliczone na skalę kanwy
        const z = r.width / el.offsetWidth || 1;
        const g = el.cloneNode(true) as HTMLElement;
        g.removeAttribute("data-id"); g.removeAttribute("tabindex"); g.setAttribute("aria-hidden", "true");
        g.classList.add("flyer");
        el.parentElement.appendChild(g);
        const dx = (tgt.left + tgt.width / 2 - (r.left + r.width / 2)) / z, dy = (tgt.top + tgt.height / 2 - (r.top + r.height / 2)) / z;
        const sc = Math.max(0.04, Math.min(0.2, 26 / Math.max(r.width, r.height)));
        const a = g.animate([
          { transform: "none", opacity: 1, offset: 0 },
          { transform: "translate(0px,-10px) scale(1.06) rotate(-2deg)", opacity: 1, offset: 0.14 },
          { transform: `translate(${dx * 0.45}px,${dy * 0.45 - Math.min(90, Math.abs(dy) * 0.25)}px) scale(${(1 + sc) / 2.4}) rotate(-6deg)`, opacity: 1, offset: 0.55 },
          { transform: `translate(${dx}px,${dy}px) scale(${sc}) rotate(8deg)`, opacity: 0.35, offset: 1 },
        ], { duration: 820 + flew * 120, delay: flew * 120, easing: "cubic-bezier(.45,0,.25,1)", fill: "both" });
        a.onfinish = () => { g.remove(); pulse(); };
        flew++;
      }
      remember(); finish();
      if (!flew && todo.some((id) => !seen.includes(id))) pulse();
    }, 350);
    return () => clearTimeout(timer);
  }, [ids]);   // eslint-disable-line react-hooks/exhaustive-deps
  return gone;
}

export function Board(p: BoardProps) {
  const router = useRouter();
  // paczka 88: świeżo ukończone (leaving) nie są już zadaniami kanwy; ich kafelek tylko maleje i leci do przycisku Archiwum
  const tasks = useMemo(() => p.tasks.filter((t) => !t.leaving), [p.tasks]);
  const archBtn = useRef<HTMLButtonElement>(null);
  const gone = useFlyToArchive(p.tasks, archBtn);
  const flying = useMemo(() => p.tasks.filter((t) => t.leaving && !gone.has(t.id)), [p.tasks, gone]);
  const { toast, show, run } = useToast();
  const { view, onView } = useView("board");
  const barRef = useRef<HTMLDivElement>(null);
  useFitBar(barRef);   // paczka 61: za wąsko = same ikony
  const api = useRef<CanvasApi | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [chatMode, setChatMode] = useState<ChatMode>(null);   // paczka 77: tryb panelu rozmowy w className .app
  const [chatOpen, setChatOpen] = useState(false);   // paczka 68: panel rozmowy po lewej z historią: kolejka przechodzi do jego nagłówka
  const [selGroup, setSelGroup] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [tmenu, setTmenu] = useState<{ id: string; x: number; y: number } | null>(null);   // menu kafelka (prawy klik)
  const [namer, setNamer] = useState<"tile" | "group" | null>(null);
  const [arch, setArch] = useState<"done" | "trash" | null>(null);
  const [proj, setProj] = useState(false);
  const [q, setQ] = useState("");
  const [focus, setFocus] = useState<string | null>(null);        // kafelek do wyśrodkowania, gdy kanwa będzie na ekranie
  const [projFocus, setProjFocus] = useState<string | null>(null);
  const [archFocus, setArchFocus] = useState<string | null>(null);
  const off = !!arch || proj;   // widok archiwum albo projektów zakrywa kanwę
  const undoL = useUndoLayout(run);
  const applied = useRef<string>("");

  useEffect(() => { setSel((s) => { const n = new Set([...s].filter((id) => tasks.some((t) => t.id === id))); return n.size === s.size ? s : n; }); }, [tasks]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { setMenu(false); setConfirm(false); setNamer(null); setSel(new Set()); setSelGroup(null); } };
    document.addEventListener("keydown", key); return () => document.removeEventListener("keydown", key);
  }, []);
  // wejście z adresu (wynik szukania na innym ekranie): otwórz widok, potem wyczyść adres, żeby odświeżenie wracało na kanwę
  useEffect(() => {
    const i = p.initial, key = JSON.stringify(i);
    if (!i || applied.current === key) return;
    applied.current = key;
    if (i.view === "projects") { setProj(true); setArch(null); setProjFocus(i.p ?? null); }
    else if (i.view === "done" || i.view === "trash") { setArch(i.view); setProj(false); setArchFocus(i.t ?? null); }
    else if (i.focus) { setArch(null); setProj(false); onView("canvas"); setFocus(i.focus); }
    else return;
    window.history.replaceState(window.history.state, "", "/");
  }, [p.initial]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!focus || off || view !== "canvas") return;
    const t = setTimeout(() => { api.current?.centerOn(focus); setSel(new Set([focus])); setSelGroup(null); setFocus(null); }, 120);
    return () => clearTimeout(t);
  }, [focus, off, view]);

  const byId = useMemo(() => new Map(p.tasks.map((t) => [t.id, t])), [p.tasks]);   // także odlatujące: kafelek rysuje się do końca lotu
  const words = useMemo(() => tokens(q), [q]);
  // trafienia wśród kafelków z tego samego indeksu, co lista wyników
  const hitIds = useMemo(() => new Set(p.index.filter((it) => it.kind === "task" && matches(it.hay, words)).map((it) => it.id)), [p.index, words]);
  const hits = useMemo(() => (words.length ? tasks.filter((t) => hitIds.has(t.id)) : tasks), [tasks, words, hitIds]);
  // w trakcie szukania pasujące kafelki zostają, reszta blednie
  // odlatujący kafelek startuje z miejsca, w którym był na ekranie (bez zapisanej pozycji układ kanwy postawiłby go gdzie indziej)
  const seenPos = useRef<Record<string, { x: number; y: number }>>({});
  useEffect(() => { const P = api.current?.positions(); if (P) seenPos.current = { ...seenPos.current, ...P }; });
  const fly = useMemo(() => flying.map((t) => (seenPos.current[t.id] ? { ...t, pos: seenPos.current[t.id] } : t)), [flying]);
  const items: CanvasItem[] = useMemo(() => [...tasks, ...fly].map((t) => ({ id: t.id, dependsOn: t.dependsOn, pos: t.pos, cls: "task lk lk-" + t.look.key + (t.look.also ? " lk-and-" + t.look.also.key : "") + (t.simple ? " simple" : "") + " pj-" + (t.project ? Math.abs(t.project.color) % 7 : "none") + (words.length ? (hitIds.has(t.id) ? " hit" : " dim") : ""), done: t.state === "done", aria: "Otwórz zadanie " + t.title })), [tasks, fly, words.length, hitIds]);
  const groups: CanvasGroup[] = useMemo(() => p.groups.map((g) => ({ ...g })), [p.groups]);
  const group = selGroup ? p.groups.find((g) => g.id === selGroup) ?? null : null;
  const open = (id: string) => router.push(`/tasks/${id}`);
  const ids = [...sel];
  const screen: Screen = arch ?? (proj ? "projects" : "canvas");
  const showCanvas = () => { setArch(null); setProj(false); setSel(new Set()); setSelGroup(null); };
  // wynik szukania obsłużony na miejscu: zadanie → środek kanwy, projekt → widok projektów, archiwum → właściwa zakładka; reszta idzie pod adres
  const onPick = (it: SearchItem): boolean => {
    if (it.kind === "task") { if (view === "canvas") { setArch(null); setProj(false); setFocus(it.id); } else open(it.id); return true; }
    if (it.kind === "project") { setArch(null); setProj(true); setProjFocus(it.id); return true; }
    if (it.kind === "done" || it.kind === "trash") { setProj(false); setArch(it.kind); setArchFocus(it.id); return true; }
    return false;
  };

  // grupa ułożona automatycznie (np. przez agenta) dostaje na stałe prostokąt i położenia kafelków z pierwszego narysowania:
  // inaczej skakała po kanwie przy każdej zmianie wolnych kafelków
  useEffect(() => {
    const autos = p.groups.filter((g) => g.auto);
    if (!autos.length || view !== "canvas" || off) return;
    const t = setTimeout(() => {
      const rects = api.current?.groupRects() ?? {}, P = api.current?.positions() ?? {};
      autos.forEach((g) => {
        const r = rects[g.id]; if (!r) return;
        const list = g.members.filter((k) => P[k]).map((k) => ({ id: k, x: Math.round(P[k].x), y: Math.round(P[k].y) }));
        run(async () => { if (list.length) await saveTaskPositions(list); await updateGroupAction(null, g.id, { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h), auto: false }); });
      });
    }, 300);
    return () => clearTimeout(t);
  }, [p.groups, view, off]);   // eslint-disable-line react-hooks/exhaustive-deps

  const groupRect = (members: string[]) => {
    const P = api.current?.positions() ?? {};
    const xs = members.map((k) => P[k]).filter(Boolean);
    if (!xs.length) { const c = api.current?.viewCenter() ?? { x: 300, y: 300 }; return { x: Math.max(0, c.x - 180), y: Math.max(60, c.y - 120), w: 360, h: 240 }; }
    const x = Math.min(...xs.map((q) => q.x)) - GPAD, y = Math.min(...xs.map((q) => q.y)) - GPAD - GHEAD;
    return { x, y, w: Math.max(...xs.map((q) => q.x)) + TASK_SIZE.w + GPAD - x, h: Math.max(...xs.map((q) => q.y)) + TASK_SIZE.h + GPAD - y };
  };
  // tworzenie grupy nigdy nie przesuwa kafelków: ich bieżące położenia są zapisywane, a prostokąt powstaje wokół nich
  const freeze = (members: string[]) => { const P = api.current?.positions() ?? {}; const list = members.filter((k) => P[k]).map((k) => ({ id: k, x: Math.round(P[k].x), y: Math.round(P[k].y) })); return list.length ? saveTaskPositions(list) : Promise.resolve(); };
  // bez zaznaczenia: prostokąt na środku widoku obejmuje kafelki, których środek w nim leży
  const makeGroup = (name: string) => {
    let members = ids; const rect = groupRect(members);
    if (!members.length) { const P = api.current?.positions() ?? {}; members = tasks.map((t) => t.id).filter((k) => P[k] && P[k].x + TASK_SIZE.w / 2 >= rect.x && P[k].x + TASK_SIZE.w / 2 <= rect.x + rect.w && P[k].y + TASK_SIZE.h / 2 >= rect.y && P[k].y + TASK_SIZE.h / 2 <= rect.y + rect.h); }
    setNamer(null); setSel(new Set()); run(async () => { await freeze(members); const id = await createGroupAction(null, name, members, rect); setSelGroup(id); });
  };
  const batch = (op: Parameters<typeof batchTasks>[1], ok: string) => { const list = ids; setConfirm(false); setSel(new Set()); run(() => batchTasks(list, op), ok); };
  // paczka 40: „Ułóż” z gotowym układem (liczony na serwerze, bez agenta); po ułożeniu kanwa sama dopasowuje powiększenie
  const [lay, setLay] = useState<PresetKey | null>(null);
  const [fitKey, setFitKey] = useState(0);
  // grupowanie z czatu (group_canvas, krok 05 zadania „Menu Ułóż z gotowymi układami kanwy”): gdy z serwera przyjdzie całkiem nowy zestaw
  // grup automatycznych (żadna dawna nie została), kanwa sama robi „Dopasuj”, tak jak po „Ułóż”; jedna dodatkowa grupa niczego nie przesuwa
  const autoSig = p.groups.filter((g) => g.auto).map((g) => g.id).sort().join(",");
  const lastSig = useRef(autoSig);
  useEffect(() => {
    const prev = lastSig.current;
    lastSig.current = autoSig;
    if (!autoSig || prev === autoSig) return;
    const old = new Set(prev.split(",").filter(Boolean));
    if (autoSig.split(",").every((id) => !old.has(id))) setFitKey((n) => n + 1);
  }, [autoSig]);
  useEffect(() => { try { const v = localStorage.getItem("th-layout"); if (isPreset(v)) setLay(v); } catch { /* brak storage */ } }, []);
  const layoutNow = (key: PresetKey) => {
    undoL.remember(layoutSnapshot(api.current, tasks.map((t) => t.id), p.groups));
    setLay(key); try { localStorage.setItem("th-layout", key); } catch { /* brak storage */ }
    run(async () => { await autoLayout(null, key); setFitKey((n) => n + 1); }, `Ułożone: ${presetName(key)}`);
  };
  const layoutMenu = { current: lay, onPick: layoutNow };

  const n = sel.size, word = plural(n, "zadanie", "zadania", "zadań");
  const allDone = n > 0 && ids.every((id) => byId.get(id)?.state === "done");   // same ukończone: przycisk cofa „gotowe”

  return (
    <div className={appClass(chatMode)}>
      {off ? null : view === "canvas" ? (
        <Canvas zoomKey="board" apiRef={api} items={items} size={TASK_SIZE} groups={groups} render={(id) => <TaskTileView t={byId.get(id)!} />}
          selected={sel} onSelect={(s) => { setSel(s); setConfirm(false); }} selectedGroup={selGroup} onSelectGroup={setSelGroup} renaming={renaming} onRename={(id, name) => setRenaming(name == null ? null : id)}
          onOpen={(id) => { if (id) open(id); }} onMenu={(id, at) => { if (id) setTmenu({ id, ...at }); }} onMove={(moved) => run(() => saveTaskPositions(moved))}
          onLink={(from, to) => run(() => linkTasks(from, to, true), "Połączono: drugie zadanie zacznie się po pierwszym")} onUnlink={(from, to) => run(() => linkTasks(from, to, false), "Usunięto połączenie")}
          onGroupChange={(id, patch) => run(() => updateGroupAction(null, id, patch))} onGroupCreate={(rect, members) => run(async () => { await freeze(members); await createGroupAction(null, "Nowa grupa", members, rect); })}
          onUndoLayout={undoL.canUndo ? () => undoL.undo(null) : null} fitKey={fitKey}
          empty={tasks.length || flying.length ? null : (
            <div className="empty glass"><h2>Pierwsze zadanie</h2><p>Napisz na dole, co masz na głowie, albo wklej maila czy wiadomość. Task Hub zrobi z tego zadanie i poprowadzi je krok po kroku.</p></div>
          )} />
      ) : view === "draw" ? (
        <Draw tasks={tasks} onOpen={open} onToast={show} />
      ) : view === "review" ? (
        <Review tasks={tasks} onOpen={open} onDone={() => onView("canvas")} onToast={show} />
      ) : (
        <div className="listview">
          <div className="stage-grp">
            {hits.length ? hits.map((t) => (
              <button key={t.id} type="button" className={"lrow lk lk-" + t.look.key} onClick={() => open(t.id)}>
                <PrioPill base={t.base} eff={t.eff} why={t.why} />
                <span className="n-title">{t.title}</span>
                {t.due ? <DueChip due={t.due} /> : null}
                <LookTag look={t.look} />
                <span className="n-meta" style={{ margin: 0 }}>{t.progress.done}/{t.progress.all}</span>
              </button>
            )) : <p className="sub">{words.length ? "Brak pasujących zadań." : "Brak zadań."}</p>}
          </div>
        </div>
      )}

      {arch ? (
        <Archive tab={arch} onTab={setArch} counts={{ done: p.archive.done, trash: p.archive.trash }} trashDays={p.archive.trashDays} q={q}
          focus={archFocus} onFocused={() => setArchFocus(null)} onOpen={open} run={run} />
      ) : null}

      {proj ? (
        <Projects projects={p.projects} companies={p.companies} tasks={p.projTasks} focus={projFocus} onTask={open} onNew={(name) => run(() => createProjectAction(name), "Dodano projekt")}
          onPatch={(id, patch: ProjectPatch) => run(() => updateProjectAction(id, patch))} onRemove={(id) => run(() => removeProject(id), "Usunięto projekt, zadania zostały")}
          onCompanyNew={(name) => run(() => createCompanyAction(name), "Dodano firmę")} onCompanyPatch={(id, patch) => run(() => updateCompanyAction(id, patch))}
          onCompanyRemove={(id) => run(() => removeCompany(id), "Usunięto firmę, jej projekty są teraz prywatne")} />
      ) : null}

      <div className="pillbar" ref={barRef}>
        <div className="pl">
          {off ? <BackPill title={proj ? "Projekty" : "Archiwum"} onBack={showCanvas} /> : (
            <>
              <div className="gpill glass"><BrandButton open={menu} onClick={() => setMenu((m) => !m)} /></div>
              {view === "canvas" ? <div className="zslot" /> : null}
              {view === "canvas" ? <MakePill tileTitle="Nowe zadanie jako kafelek" groupTitle={n ? "Zgrupuj zaznaczone" : "Nowa grupa"} onTile={() => setNamer(namer === "tile" ? null : "tile")} onGroup={() => setNamer(namer === "group" ? null : "group")} layout={layoutMenu} /> : null}
            </>
          )}
        </div>
        {off ? null : <ViewPill view={view} onView={onView} draw />}
        <span className="sp" />
        {!off && view === "canvas" ? <AddButton tileLabel="Dodaj zadanie" groupLabel={n ? "Zgrupuj zaznaczone" : "Dodaj grupę"} onTile={() => setNamer("tile")} onGroup={() => setNamer("group")} layout={layoutMenu} /> : null}
        {off ? null : <div className="gpill glass archpill"><button ref={archBtn} className="icobtn" type="button" aria-label="Archiwum" title="Archiwum: ukończone zadania i kosz" onClick={() => { setMenu(false); setArch("done"); setProj(false); setSel(new Set()); setSelGroup(null); }}><Icon k="archive" size={16} sw={1.6} /></button></div>}
        <SearchPill index={p.index} screen={screen} value={q} onChange={setQ} onPick={onPick} />
        <AgentPill agents={p.agents} aiOn={p.aiOn} />
      </div>

      {menu ? (
        <div className="menu glass" role="menu" onPointerDown={(e) => e.stopPropagation()}>
          <button className="mi" role="menuitem" type="button" onClick={() => { setMenu(false); setProj(true); setArch(null); setSel(new Set()); setSelGroup(null); }}>Projekty<small>Kolor, ważność, język i zadania każdego projektu</small></button>
          <Link className="mi" role="menuitem" href="/settings" onClick={() => setMenu(false)}>Ustawienia<small>Agent, konektor i podłączeni klienci</small></Link>
          <Link className="mi" role="menuitem" href="/rules" onClick={() => setMenu(false)}>Zasady pracy<small>Jak agent ma działać: ogólne, projektu, narzędzia</small></Link>
          <hr />
          <form action={logout}><button className="mi" role="menuitem" type="submit" style={{ width: "100%" }}>Wyloguj</button></form>
        </div>
      ) : null}
      {menu ? <div style={{ position: "absolute", inset: 0, zIndex: 11 }} onPointerDown={() => setMenu(false)} /> : null}

      {namer === "tile" ? <Namer label="Nazwa nowego zadania" placeholder="Nazwa zadania" onClose={() => setNamer(null)} onSubmit={(name) => { setNamer(null); run(() => createTaskQuick(name), "Dodano zadanie"); }} /> : null}
      {namer === "group" ? <Namer label="Nazwa grupy" placeholder={n ? `Nazwa grupy dla ${n} ${word}` : "Nazwa grupy"} onClose={() => setNamer(null)} onSubmit={makeGroup} /> : null}
      {tmenu ? <TileMenu at={tmenu} onClose={() => setTmenu(null)} items={(() => { const id = tmenu.id, tt = byId.get(id), on = sel.has(id), done = tt?.state === "done"; return [
        { label: "Otwórz", onPick: () => open(id) },
        { label: on ? "Odznacz" : "Zaznacz", onPick: () => { const s = new Set(sel); if (on) s.delete(id); else s.add(id); setSel(s); } },
        { label: "Zgrupuj", onPick: () => { setSel(new Set([...sel, id])); setNamer("group"); } },
        { label: done ? "Wróć do pracy" : "Oznacz jako ukończone", onPick: () => run(() => batchTasks([id], { done: !done }), done ? "Przywrócono do pracy" : "Oznaczono jako ukończone") },
        { label: "Do kosza…", danger: true, onPick: () => { setSel(new Set([id])); setConfirm(true); } },
      ]; })()} /> : null}

      {!off && view === "canvas" && group && !n ? (
        <GroupBar g={group} onColor={(c) => run(() => updateGroupAction(null, group.id, { color: c }))} onRename={() => setRenaming(group.id)}
          onSelectMembers={() => { setSel(new Set(group.members)); setSelGroup(null); }} onUngroup={() => { setSelGroup(null); run(() => deleteGroupAction(null, group.id), "Rozgrupowano, kafelki zostały"); }} onClear={() => setSelGroup(null)} />
      ) : null}
      {!off && view === "canvas" && n ? (
        <div className="selbar glass" role="toolbar" aria-label="Akcje dla zaznaczonych">
          {confirm ? (
            <><span className="rb-t">Przenieść <b>{n} {word}</b> do kosza?</span><span className="dv" />
              <button className="btn danger" type="button" onClick={() => batch({ trash: true }, "Przeniesiono do kosza")}>Tak, do kosza</button><button className="btn" type="button" onClick={() => setConfirm(false)}>Anuluj</button></>
          ) : (
            <><span className="rb-t"><b>{n} {word}</b></span><span className="dv" />
              <ProjectPicker projects={p.projects} value={null} cls="btn" onPick={(id) => batch({ projectId: id }, id ? "Przypisano do projektu" : "Odpięto od projektu")} />
              <PrioPicker base={3} cls="btn" onPick={(l) => batch({ level: l }, "Zmieniono priorytet")} />
              <button className="btn" type="button" onClick={() => setNamer("group")}>Zgrupuj</button>
              {allDone ? <button className="btn" type="button" onClick={() => batch({ done: false }, "Przywrócono do pracy")}>Wróć do pracy</button>
                : <button className="btn" type="button" onClick={() => batch({ done: true }, "Oznaczono jako ukończone")}>Oznacz jako ukończone</button>}
              <button className="btn danger" type="button" onClick={() => setConfirm(true)}>Usuń</button>
              <button className="icobtn end" type="button" aria-label="Odznacz wszystko" title="Odznacz (Esc)" onClick={() => { setSel(new Set()); setConfirm(false); }}><Icon k="x" size={12} sw={2} /></button></>
          )}
        </div>
      ) : null}

      {off ? null : <AgentFeed items={p.feed} work={p.work ?? null} onWithdraw={() => withdrawMessages(null).then(show)} onQueueNext={(key) => queueNext(key, null).then(show)} queue={chatOpen ? null : <QueuePanel queue={p.agentQueue} onToast={show} onStop={(id) => stopWork(p.agentQueue.now?.taskId ?? "", id).then(show)} events={p.feed} />} />}

      {/* paczka 68 (wersja A „Rozmowa z boku”): rozmowa w panelu po lewej także na głównej kanwie; kolejka Claude w jego nagłówku */}
      {off ? null : <Dock action={chat} taskId={null} side onSideOpen={setChatOpen} onSideMode={setChatMode} historyTitle="Rozmowa o wszystkich zadaniach"
        head={<QueuePanel variant="head" queue={p.agentQueue} onToast={show} onStop={(id) => stopWork(p.agentQueue.now?.taskId ?? "", id).then(show)} events={p.feed} />}
        busyText={p.aiOn ? "Agent myśli…" : "Zapisuję…"} placeholder="Co masz na głowie? Wklej maila, wiadomość albo opisz zadanie…" />}
      <Toast text={toast} />
    </div>
  );
}
