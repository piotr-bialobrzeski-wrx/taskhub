"use client";
// Poziom 2: kafelek zadania (origin) i kafelki kroków na kanwie, panel szczegółów (treść z serwera), pasek stanu, dok w kontekście zadania.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Canvas, type CanvasApi, type CanvasGroup, type CanvasItem } from "./Canvas";
import { GHEAD, GPAD, STEP_SIZE } from "@/lib/canvas/layout";
import { Icon, LookTag, Lvl, TS_LABEL, ToolChip, plural, type GroupVM, type StepTile, type TaskStateKey, type TileActivity } from "./ui";
import { waiting, type Queue } from "@/lib/auto";
import { GroupBar, layoutSnapshot, useUndoLayout } from "./Board";
import { AddButton, AgentPill, BackPill, MakePill, ViewPill, useFitBar, useView } from "./pills";
import type { CodexState, Runner } from "@/lib/agent/runner";
import { SearchPill } from "./SearchPill";
import type { SearchItem } from "@/lib/search-core";
import { AgentFeed, Dock, MoreMenu, Namer, TileMenu, Toast, useToast } from "./widgets";
import type { FeedItem, WorkBubble } from "@/lib/feed";
import type { AgentQueue } from "@/lib/agent/work";
import { QueuePanel, StepQueueStatus } from "./Queue";
import { appClass, type ChatMode } from "@/lib/chat-side";
import { InlineText } from "@/components/StepFields";
import { Activity } from "@/components/Activity";
import { useOwnClock } from "@/components/OwnClock";
import { splitSimple, addStepQuick, autoLayout, batchSteps, chat, createGroupAction, deleteGroupAction, handoff, linkSteps, openedStep, queueNext, removeStep, saveStepPositions, stopWork, updateGroupAction, withdrawMessages } from "@/app/actions";

export type TaskCanvasProps = {
  project: { name: string; color: string } | null;   // projekt zadania w nagłówku karty kroku (paczka 15, punkt 6)
  task: { id: string; title: string; base: number; eff: number; why: string; state: TaskStateKey; progress: { done: number; all: number }; estText: string; activity: TileActivity | null; pending: number };
  queue: Queue | null;                     // wiadomości Piotra bez odpowiedzi: kto je weźmie i kiedy (karta nad dokiem, historia rozmowy)
  steps: (StepTile & { toolName: string })[];
  groups: GroupVM[]; index: SearchItem[];
  aiOn: boolean; agent: Runner; codex?: CodexState; feed: FeedItem[];
  agentQueue: AgentQueue;                  // kolejka agenta: wskaźnik w lewym dolnym rogu (paczka 18)
  work: WorkBubble | null;                 // dymek pracy nad polem czatu: Claude pracuje nad tym zadaniem albo wysłana wiadomość czeka
  focus: string | null;
  runbar: ReactNode;                       // treść paska stanu nad kanwą
  runAction?: { label: string; anchor: string } | null;   // przycisk w pasku: otwiera panel zadania i rozwija wskazaną sekcję
  taskBar: ReactNode; taskBody: ReactNode; // panel zadania
  panels: Record<string, ReactNode>;       // panele kroków, klucz = id kroku
  questions: ReactNode | null;             // karta pytania Claude (paczka 68: stoi w panelu rozmowy nad polem)
  ask?: { id: string; stepId: string | null; label: string | null; title: string } | null;   // to pytanie: którego kroku dotyczy
  simple?: boolean;                        // paczka 66: proste zadanie: od razu kartka jedynego kroku, „Wróć” prowadzi na główną kanwę
};

const pad = (n: number) => String(n).padStart(2, "0");

export function TaskCanvas(p: TaskCanvasProps) {
  const router = useRouter();
  const simpleRef = useRef(!!p.simple); simpleRef.current = !!p.simple;
  const { toast, show, run } = useToast();
  const undoL = useUndoLayout(run);
  const { view, onView } = useView("task");
  const barRef = useRef<HTMLDivElement>(null);
  useFitBar(barRef);   // paczka 61: za wąsko = same ikony
  const api = useRef<CanvasApi | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [selGroup, setSelGroup] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [panel, setPanel] = useState<string | null>(() => (p.simple && p.steps[0] ? p.steps[0].id : p.focus && p.steps.some((s) => s.id === p.focus) ? p.focus : null));
  // proste zadanie nie ma kanwy kroków: zamknięcie kartki wraca na główną kanwę
  const closePanel = () => { if (p.simple) { router.push("/"); return; } setPanel(null); setSel(new Set()); };
  const [chatMode, setChatMode] = useState<ChatMode>(null);   // paczka 77: tryb panelu rozmowy w className .app (nie dopisywany do DOM)
  const [chatOpen, setChatOpen] = useState(false);   // czat po lewej z historią (widok kroku): kolejka przechodzi do jego nagłówka
  const [confirm, setConfirm] = useState(false);
  const [tmenu, setTmenu] = useState<{ id: string | null; x: number; y: number } | null>(null);   // menu kafelka (prawy klik); null = kafelek zadania
  const [namer, setNamer] = useState<"tile" | "group" | null>(null);
  // kontekst pola czatu: domyślnie to, co jest otwarte (krok w panelu, inaczej zadanie); X zawęża o poziom wyżej (krok → zadanie → wszystkie zadania)
  // paczka 31 (wariant A „Jedna oś, szersze wstawki”): otwarta karta zawsze zakrywa cały ekran, bez przełącznika szerokości i bez uchwytu;
  // szerokości treści (760 tekst, 2 × 660 porównania, 1440 tabele; paczka 42) ustala CSS (.detail, .d-body)
  // przycisk w pasku („Rozpisz teraz”): panel zadania i rozwinięta sekcja, do której prowadzi
  const runAct = (anchor: string) => { setSel(new Set()); setPanel("__task"); setTimeout(() => { const el = document.getElementById(anchor); if (el instanceof HTMLDetailsElement) el.open = true; el?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, 80); };
  useEffect(() => {
    setSel((s) => { const n = new Set([...s].filter((id) => p.steps.some((x) => x.id === id))); return n.size === s.size ? s : n; });
    setPanel((cur) => (cur && cur !== "__task" && !p.steps.some((x) => x.id === cur) ? null : cur));
  }, [p.steps]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { setConfirm(false); setNamer(null); setSel(new Set()); setSelGroup(null); if (simpleRef.current) router.push("/"); else setPanel(null); } };
    document.addEventListener("keydown", key); return () => document.removeEventListener("keydown", key);
  }, []);

  const byId = useMemo(() => new Map(p.steps.map((s) => [s.id, s])), [p.steps]);
  // kropka „Claude zmienił ten krok” gaśnie od razu po otwarciu kroku (serwer zapisuje otwarcie w tle, bez odświeżenia)
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const seen = (id: string) => { const s = byId.get(id); if (s?.fresh && !opened.has(id)) { setOpened((o) => new Set(o).add(id)); void openedStep(t.id, id); } };
  useEffect(() => { if (panel && panel !== "__task") seen(panel); });   // krok zmienił się, gdy jego panel był otwarty: to też otwarcie
  const items: CanvasItem[] = useMemo(() => p.steps.map((s) => ({ id: s.id, dependsOn: s.dependsOn, pos: s.pos, cls: "lk lk-" + s.look.key + (panel === s.id ? " sel" : ""), done: s.state === "done", aria: `Krok ${s.idx}: ${s.title}` })), [p.steps, panel]);
  const groups: CanvasGroup[] = useMemo(() => p.groups.map((g) => ({ ...g })), [p.groups]);
  const group = selGroup ? p.groups.find((g) => g.id === selGroup) ?? null : null;
  const ids = [...sel], n = sel.size, word = plural(n, "krok", "kroki", "kroków");
  const allDone = n > 0 && ids.every((id) => byId.get(id)?.state === "done");
  const t = p.task;

  const groupRect = (members: string[]) => {
    const P = api.current?.positions() ?? {};
    const xs = members.map((k) => P[k]).filter(Boolean);
    if (!xs.length) { const c = api.current?.viewCenter() ?? { x: 400, y: 300 }; return { x: Math.max(0, c.x - 180), y: Math.max(60, c.y - 100), w: 360, h: 200 }; }
    const x = Math.min(...xs.map((q) => q.x)) - GPAD, y = Math.min(...xs.map((q) => q.y)) - GPAD - GHEAD;
    return { x, y, w: Math.max(...xs.map((q) => q.x)) + STEP_SIZE.w + GPAD - x, h: Math.max(...xs.map((q) => q.y)) + STEP_SIZE.h + GPAD - y };
  };
  const freeze = (members: string[]) => { const P = api.current?.positions() ?? {}; const list = members.filter((k) => P[k]).map((k) => ({ id: k, x: Math.round(P[k].x), y: Math.round(P[k].y) })); return list.length ? saveStepPositions(t.id, list) : Promise.resolve(); };
  const after = n === 1 ? ids[0] : panel && panel !== "__task" ? panel : null;
  // pojedyncze kliknięcie otwiera panel kroku (pierścień akcentu); zaznaczenie zbiorcze to ramka albo Shift/Ctrl
  const openStep = (id: string) => { setSel(new Set()); setSelGroup(null); setPanel(id); setConfirm(false); seen(id); };
  // pasek panelu kroku: numer, tytuł (edycja klikiem, do 2 linii), stan; narzędzie jest w technikaliach, nie dubluje się tu
  const stepBar = (s: StepTile & { toolName: string }) => (
    <>{p.simple ? null : <span className="n-num">{pad(s.idx)}</span>}<InlineText taskId={t.id} stepId={s.id} field="title" value={s.title} as="bar" placeholder="Tytuł kroku" />
      {/* paczka 15: bez znaczka stanu (stan mówi kolor kafelka i ramka „Teraz”); obok tytułu tylko projekt */}
      {p.project ? <span className="d-proj" title={`Projekt: ${p.project.name}`}><i className="d" style={{ ["--c" as string]: p.project.color }} /><span>{p.project.name}</span></span> : null}
      <span className="sp" /></>
  );
  const [pull, setPull] = useState(0);
  const pullRef = useRef<number | null>(null);
  const onPullDown = (e: React.PointerEvent) => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); pullRef.current = e.clientY; };
  const onPullMove = (e: React.PointerEvent) => { if (pullRef.current != null) setPull(Math.max(0, e.clientY - pullRef.current)); };
  const endPull = () => { if (pullRef.current == null) return; pullRef.current = null; if (pull > 110) closePanel(); setPull(0); };
  const cur = panel && panel !== "__task" ? byId.get(panel) ?? null : null;
  // zegar czasu Piotra na otwartym kroku jego własnym (narzędzie „Piotr sam”), póki nie jest zrobiony; jeden hak obsługuje panel i szufladę na telefonie
  const asideRef = useRef<HTMLElement>(null);
  useOwnClock(t.id, cur && cur.tool === "manual" && cur.state !== "done" ? cur.id : null, asideRef);
  // kontekst wiadomości wynika z widoku i nie zajmuje miejsca nad polem: otwarty krok, inaczej całe zadanie (ogólny kanwas ma własny dok)
  const ctxGlobal = false;
  const ctxStep = cur;
  // paczka 68 (wersja A „Rozmowa z boku”): pytanie Claude stoi na dole wątku nad jedynym polem, które wtedy na nie odpowiada.
  // W widoku zadania i w kroku, którego dotyczy: pełna karta; w innym kroku tylko pasek „Claude pyta w kroku …” z przejściem do niego.
  const ask = p.ask ?? null;
  const askHere = !!ask && (!cur || !ask.stepId || cur.id === ask.stepId || !!p.simple);
  const askAway = !!ask && !askHere && !!ask.stepId && byId.has(ask.stepId);
  const askNode = askHere ? p.questions
    : askAway ? <div className="askstrip"><span className="ask-n">{ask!.label}</span><span className="ask-t">Claude pyta w kroku {ask!.label} „{ask!.title}”</span><button className="btn" type="button" onClick={() => openStep(ask!.stepId!)}>Przejdź</button></div>
    : null;
  // wynik szukania: krok tego zadania otwiera się na miejscu (panel + środek kanwy); reszta prowadzi pod swój adres
  const onPick = (it: SearchItem): boolean => {
    if (it.kind !== "step" || it.taskId !== t.id) return false;
    openStep(it.id); if (view === "canvas") api.current?.centerOn(it.id); return true;
  };
  const layoutNow = () => { undoL.remember(layoutSnapshot(api.current, p.steps.map((s) => s.id), p.groups)); run(() => autoLayout(t.id), "Ułożono"); };

  return (
    <div className={appClass(chatMode, panel ? "haspanel" : null)}>
      {view === "canvas" ? (
        <Canvas zoomKey={"task"} apiRef={api} items={items} size={STEP_SIZE} groups={groups} render={(id) => { const s = byId.get(id)!; return (
            <>
              {/* paczka 34, wariant C: zamiast paska u góry drobna etykieta stanu w rogu, obok numeru i narzędzia */}
              <span className="n-top"><span className="n-num">{pad(s.idx)}</span><ToolChip tool={s.tool} label={s.toolName} /><LookTag look={s.look} /></span>
              <span className="n-title">{s.title}</span>
              {/* dolna linia: praca na żywo → co Claude zrobił w tym biegu → dokąd poszło → plan; kropka = zmienione, jeszcze nieotwarte */}
              <span className="n-meta">{s.activity ? <Activity text={s.activity.text} detail={s.activity.detail} since={s.activity.since} />
                : s.touched ? <span className="act" title={s.touched}><span className="act-t">{s.touched}</span></span>
                : s.destHref ? <a className="n-dest" href={s.destHref} target="_blank" rel="noopener" title={s.destHref} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>{s.meta}</a>
                : s.meta}</span>
              {s.fresh && !opened.has(s.id) ? <i className="n-dot" title="Claude zmienił ten krok, jeszcze go nie otwierałeś" /> : null}
            </>); }}
          origin={{ cls: "task " + t.state + (t.activity ? " agent" : ""), node: (
            <>
              {/* nagłówek: priorytet i jedna plakietka stanu; wiadomości czekające idą do linii na dole, żeby nic nie wychodziło poza kafelek */}
              <span className="n-top"><Lvl base={t.base} eff={t.eff} why={t.why} /><span className="st" style={{ marginLeft: "auto", background: "color-mix(in srgb, var(--text) 14%, transparent)", color: "var(--text)" }}>{TS_LABEL[t.state]}</span></span>
              <span className="n-title" style={{ WebkitLineClamp: 3 }}>{t.title}</span>
              <span className="n-meta">{t.activity ? <Activity text={t.activity.text} detail={null} since={t.activity.since} who="Claude" />
                : t.pending ? <span title="Twoje wiadomości czekają na odpowiedź agenta">{waiting(t.pending)} · {t.progress.done}/{t.progress.all} kroków</span>
                : `${t.progress.done}/${t.progress.all} kroków · ${t.estText}`}</span>
            </>) }}
          selected={sel} onSelect={(s) => { setSel(s); setConfirm(false); if (!s.size) setPanel(null); }} selectedGroup={selGroup} onSelectGroup={setSelGroup} renaming={renaming} onRename={(id, name) => setRenaming(name == null ? null : id)}
          onOpen={(id) => { if (id) openStep(id); else setPanel("__task"); }} onClickTile={(id) => { if (id === "__origin") { setSel(new Set()); setPanel("__task"); } else openStep(id); }}
          onMenu={(id, at) => setTmenu({ id, ...at })} onMove={(moved) => run(() => saveStepPositions(t.id, moved))}
          onLink={(from, to) => run(() => linkSteps(t.id, from, to, true), "Połączono: drugi krok zacznie się po pierwszym")} onUnlink={(from, to) => run(() => linkSteps(t.id, from, to, false), "Usunięto połączenie")}
          onGroupChange={(id, patch) => run(() => updateGroupAction(t.id, id, patch))} onGroupCreate={(rect, members) => run(async () => { await freeze(members); await createGroupAction(t.id, "Nowa grupa", members, rect); })}
          onAutoLayout={layoutNow} onUndoLayout={undoL.canUndo ? () => undoL.undo(t.id) : null} />
      ) : (
        <div className="listview">
          <div className="stage-grp">
            <button type="button" className="lrow" onClick={() => setPanel("__task")}><Lvl base={t.base} eff={t.eff} why={t.why} /><span className="n-title">{t.title}</span><span className="n-meta" style={{ margin: 0 }}>{t.progress.done}/{t.progress.all}</span></button>
            {p.steps.map((s) => (
              <button key={s.id} type="button" className={"lrow lk lk-" + s.look.key + (s.dim ? " dim" : "") + (s.glow ? " " + s.glow : "")} onClick={() => openStep(s.id)}>
                <span className="n-num">{pad(s.idx)}</span><ToolChip tool={s.tool} label={s.toolName} />
                <span className="n-title">{s.title}</span>{s.touched ? <span className="n-dest act"><span className="act-t">{s.touched}</span></span> : s.dest ? <span className="n-dest">{s.dest}</span> : null}<LookTag look={s.look} />
                {s.fresh && !opened.has(s.id) ? <i className="n-dot" title="Claude zmienił ten krok, jeszcze go nie otwierałeś" /> : null}
              </button>
            ))}
            {p.steps.length ? null : <p className="sub">Brak kroków.</p>}
          </div>
        </div>
      )}

      <div className="pillbar" ref={barRef}>
        <div className="pl">
          <BackPill onBack={() => router.push("/")}><Lvl base={t.base} eff={t.eff} why={t.why} /><span className="ct">{t.title}</span></BackPill>
          {view === "canvas" ? <div className="zslot" /> : null}
          {view === "canvas" ? <MakePill tileTitle={after ? "Nowy krok po zaznaczonym" : "Nowy krok"} groupTitle={n ? "Zgrupuj zaznaczone" : "Nowa grupa"} onTile={() => setNamer(namer === "tile" ? null : "tile")} onGroup={() => setNamer(namer === "group" ? null : "group")} /> : null}
        </div>
        <ViewPill view={view} onView={onView} />
        <span className="sp" />
        {view === "canvas" ? <AddButton tileLabel={after ? "Dodaj krok po zaznaczonym" : "Dodaj krok"} groupLabel={n ? "Zgrupuj zaznaczone" : "Dodaj grupę"} onTile={() => setNamer("tile")} onGroup={() => setNamer("group")} /> : null}
        <SearchPill index={p.index} screen="task" here={t.id} onPick={onPick} />
        <AgentPill agent={p.agent} codex={p.codex} aiOn={p.aiOn} />
      </div>

      {p.runbar ? <div className="runbar glass">{p.runbar}{p.runAction ? <button className="btn" type="button" onClick={() => runAct(p.runAction!.anchor)}>{p.runAction.label}</button> : null}</div> : null}

      {namer === "tile" ? <Namer label="Nazwa nowego kroku" placeholder={after ? "Nazwa kroku (po zaznaczonym)" : "Nazwa kroku"} onClose={() => setNamer(null)} onSubmit={(name) => { setNamer(null); run(() => addStepQuick(t.id, name, after), "Dodano krok"); }} /> : null}
      {namer === "group" ? <Namer label="Nazwa grupy" placeholder={n ? `Nazwa grupy dla ${n} ${word}` : "Nazwa grupy"} onClose={() => setNamer(null)} onSubmit={(name) => { const members = ids; const rect = groupRect(members); setNamer(null); setSel(new Set()); setPanel(null); run(async () => { await freeze(members); const id = await createGroupAction(t.id, name, members, rect); setSelGroup(id); }); }} /> : null}
      {tmenu ? <TileMenu at={tmenu} onClose={() => setTmenu(null)} items={(() => { const id = tmenu.id; if (!id) return [{ label: "Otwórz zadanie", onPick: () => { setSel(new Set()); setPanel("__task"); } }]; const st = byId.get(id), on = sel.has(id), done = st?.state === "done"; return [
        { label: "Otwórz", onPick: () => openStep(id) },
        ...(st && st.state === "ready" && st.look.key !== "live" && st.tool !== "manual" && !p.aiOn ? [{ label: "Uruchom", onPick: () => run(() => handoff(t.id, id), "Claude bierze ten krok") }] : []),
        { label: on ? "Odznacz" : "Zaznacz", onPick: () => { const s = new Set(sel); if (on) s.delete(id); else s.add(id); setSel(s); } },
        { label: "Zgrupuj", onPick: () => { setSel(new Set([...sel, id])); setNamer("group"); } },
        { label: done ? "Wróć do pracy" : "Oznacz jako zrobione", onPick: () => run(() => batchSteps(t.id, [id], { done: !done }), done ? "Przywrócono do pracy" : "Oznaczono jako zrobione") },
        { label: "Usuń…", danger: true, onPick: () => { setPanel(null); setSel(new Set([id])); setConfirm(true); } },
      ]; })()} /> : null}

      {view === "canvas" && group && !n ? (
        <GroupBar g={group} onColor={(c) => run(() => updateGroupAction(t.id, group.id, { color: c }))} onRename={() => setRenaming(group.id)}
          onSelectMembers={() => { setSel(new Set(group.members)); setSelGroup(null); }} onUngroup={() => { setSelGroup(null); run(() => deleteGroupAction(t.id, group.id), "Rozgrupowano, kafelki zostały"); }} onClear={() => setSelGroup(null)} />
      ) : null}
      {view === "canvas" && (n > 1 || (n === 1 && confirm)) ? (   /* jeden krok: tylko potwierdzenie usunięcia z menu kafelka */
        <div className="selbar glass" role="toolbar" aria-label="Akcje dla zaznaczonych">
          {confirm ? (
            <><span className="rb-t">Usunąć <b>{n} {word}</b>? Tego nie da się cofnąć.</span><span className="dv" />
              <button className="btn danger" type="button" onClick={() => { const list = ids; setConfirm(false); setSel(new Set()); setPanel(null); run(() => batchSteps(t.id, list, { remove: true }), "Usunięto"); }}>Tak, usuń</button><button className="btn" type="button" onClick={() => setConfirm(false)}>Anuluj</button></>
          ) : (
            <><span className="rb-t"><b>{n} {word}</b></span><span className="dv" />
              <button className="btn" type="button" onClick={() => setNamer("group")}>Zgrupuj</button>
              {allDone ? <button className="btn" type="button" onClick={() => { const list = ids; setSel(new Set()); run(() => batchSteps(t.id, list, { done: false }), "Przywrócono do pracy"); }}>Wróć do pracy</button>
                : <button className="btn" type="button" onClick={() => { const list = ids; setSel(new Set()); run(() => batchSteps(t.id, list, { done: true }), "Oznaczono jako zrobione"); }}>Oznacz jako zrobione</button>}
              <button className="btn danger" type="button" onClick={() => setConfirm(true)}>Usuń</button>
              <button className="icobtn end" type="button" aria-label="Odznacz wszystko" title="Odznacz (Esc)" onClick={() => { setSel(new Set()); setConfirm(false); }}><Icon k="x" size={12} sw={2} /></button></>
          )}
        </div>
      ) : null}

      {panel ? (
        <aside ref={asideRef} className="detail" style={pull ? { transform: `translateY(${pull}px)`, transition: "none" } : undefined} aria-live="polite" onPointerDown={(e) => e.stopPropagation()}>
          {/* telefon: szuflada od dołu; uchwyt pociągnięty w dół zamyka krok */}
          <div className="dhandle" aria-hidden="true" onPointerDown={onPullDown} onPointerMove={onPullMove} onPointerUp={endPull} onPointerCancel={() => { pullRef.current = null; setPull(0); }} />
          {/* lewy górny róg: strzałka wstecz zamyka kartę (jak Esc), obok nazwa zadania albo kroku */}
          <div className="d-bar">
            <button className="icobtn d-back" type="button" aria-label="Wróć" title="Wróć (Esc)" onClick={closePanel}><Icon k="back" size={16} sw={1.9} /></button>
            {panel === "__task" ? p.taskBar : cur ? stepBar(cur) : null}
            {p.simple && cur ? <button className="icobtn d-split" type="button" aria-label="Rozpisz na kroki" title="Rozpisz na kroki: Claude doda kroki, ta czynność zostanie krokiem 01" onClick={() => run(async () => { await splitSimple(t.id); }, "Claude rozpisze zadanie na kroki")}><Icon k="split" size={16} sw={1.7} /></button> : null}
            {cur ? <MoreMenu label="Więcej" items={[{ label: "Usuń krok", danger: true, confirm: "Usunąć ten krok? Tego nie da się cofnąć.", yes: "Tak, usuń", onPick: () => { const id = cur.id; setPanel(null); setSel(new Set()); run(() => removeStep(t.id, id), "Usunięto krok"); } }]} /> : null}
          </div>
          <div className="d-body" key={panel}>{panel === "__task" ? p.taskBody : p.panels[panel]}</div>
        </aside>
      ) : null}

      {/* odpowiedzi agenta (to, co jest w historii rozmowy) w lewym dolnym rogu ekranu */}
      <AgentFeed items={cur ? p.feed.filter((f) => f.stepId === cur.id) : p.feed} work={p.work} onStop={(id) => run(async () => show(await stopWork(t.id, id)))} className={panel ? "withpanel" : ""}
        stepLabel={(id) => (byId.has(id) ? pad(byId.get(id)!.idx) : null)} onStep={openStep}
        queue={chatOpen ? null : <QueuePanel queue={p.agentQueue} taskId={t.id} onToast={show} onStop={(id) => run(async () => show(await stopWork(t.id, id)))} events={p.feed} onStep={openStep} />}
        status={cur ? <StepQueueStatus queue={p.agentQueue} stepId={cur.id} taskId={t.id} onNext={(key) => run(async () => show(await queueNext(key, t.id)))} onStop={(id) => run(async () => show(await stopWork(t.id, id)))} /> : null}
        onQueueNext={(key) => run(async () => show(await queueNext(key, t.id)))} onWithdraw={() => run(async () => show(await withdrawMessages(t.id)))} />

      {/* paczka 52: w widoku kroku czat stoi po lewej na całą wysokość obok kartki; widok zadania (kanwa, karta zadania) bez zmian */}
      {/* krok 04: przy otwartym czacie kolejka Claude to licznik w nagłówku czatu, a status tego kroku stoi nad polem (wyżej, w AgentFeed) */}
      {/* paczka 57: każdy krok ma własny wątek rozmowy; w widoku zadania wątek zadania i skróty do wątków kroków */}
      {/* paczka 68: panel po lewej także na kanwie zadania (pasek na środku znika); pytanie Claude w panelu, bez osobnego okna */}
      <Dock action={chat} taskId={ctxGlobal ? null : t.id} stepId={ctxStep?.id ?? null} side onSideOpen={setChatOpen} onSideMode={setChatMode}
        ask={askNode} reply={askHere && ask ? { questionId: ask.id, label: ask.label ? `z kroku ${ask.label}` : "Claude" } : null}
        head={<QueuePanel variant="head" queue={p.agentQueue} taskId={t.id} onToast={show} onStop={(id) => run(async () => show(await stopWork(t.id, id)))} events={p.feed} onStep={openStep} />} busyText={p.aiOn ? "Agent myśli…" : "Zapisuję…"}
        historyTitle={ctxStep && !p.simple ? `Rozmowa w kroku ${pad(ctxStep.idx)}` : "Rozmowa w zadaniu"} onStep={openStep}
        stepName={(id) => { const s = byId.get(id); return s ? { label: pad(s.idx), title: s.title } : null; }}
        queue={ctxGlobal ? null : p.queue} version={`${p.feed.at(-1)?.id ?? ""}|${p.queue?.n ?? 0}|${p.queue?.kind ?? ""}|${p.queue?.activity?.text ?? ""}`}
        placeholder={ctxGlobal ? "Co masz na głowie? Wklej maila, wiadomość albo opisz zadanie…" : "Napisz, co dalej"} />
      <Toast text={toast} />
    </div>
  );
}
