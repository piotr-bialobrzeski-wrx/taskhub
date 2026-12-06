"use client";
// Pigułki górnego paska wspólne dla wszystkich ekranów: logo-menu, wstecz, Kafelek/Grupa, widok, agent.
import { useEffect, useRef, useState, useTransition, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { Icon } from "./ui";
import { PRESETS, type PresetKey } from "@/lib/canvas/presets";
import { setAgentOn } from "@/app/actions";
import type { AgentBar } from "@/lib/agent/runner";
import { AGENTS, AGENT_LABELS, AGENT_LETTERS, type AgentKey } from "@/lib/schema";

// Paczka 84: pigułka agentów zamiast przełącznika Claude | GPT. Każda litera to inny agent (C = Claude, G = GPT, L = lokalny model na Macu);
// klik włącza albo wyłącza mu dostęp do pracy w całym Task Hub. Litera miga, gdy ten agent właśnie pracuje (liczba = ile rzeczy naraz).
// Domyślnie wszystko robi Claude; GPT i lokalny biorą tylko kroki, o które Piotr ich poprosi w zadaniu.
const AGENT_HINT: Record<AgentKey, string> = {
  claude: "Claude robi wszystko, o co nie prosisz innego agenta",
  gpt: "GPT (Codex na Twoim koncie ChatGPT) robi to, o co go poprosisz w zadaniu, np. „zrób to przez GPT” albo „sprawdzi GPT”",
  local: "Model na Twoim Macu bez internetu (Ollama) robi to, o co go poprosisz w zadaniu, np. „zrób to lokalnie”",
};
const NOT_READY: Record<AgentKey, string> = {
  claude: "Mac nie odzywa się, więc teraz pracuje tylko Claude w chmurze",
  gpt: "Codex na Macu nie jest gotowy (w Terminalu: codex login), więc kroki dla GPT czekają",
  local: "Na Macu nie ma Ollamy z modelem (Ustawienia → Agent lokalny), więc kroki dla agenta lokalnego czekają",
};
export function AgentPill({ agents, aiOn }: { agents: AgentBar; aiOn: boolean }) {
  const [on, setOn] = useState(agents.on);
  const [pending, start] = useTransition();
  useEffect(() => setOn(agents.on), [agents.on]);
  const flip = (k: AgentKey) => {
    if (pending) return;
    const v = !on[k];
    setOn({ ...on, [k]: v });
    start(async () => { try { await setAgentOn(k, v); } catch { setOn(agents.on); } });
  };
  return (
    <div className="gpill glass agents" role="group" aria-label="Agent" title={aiOn ? "Agent wbudowany w aplikację" : undefined}>
      {AGENTS.map((k) => {
        const busy = on[k] ? agents.busy[k] : 0;
        const wait = on[k] && !agents.ready[k] && k !== "claude";
        const tip = `${AGENT_LABELS[k]}: ${on[k] ? "włączony" : "wyłączony"}${busy ? `, pracuje teraz${busy > 1 ? ` (${busy} rzeczy)` : ""}` : ""}. ${wait ? NOT_READY[k] : AGENT_HINT[k]}. Klik ${on[k] ? "wyłącza" : "włącza"}.`;
        return (
          <button key={k} type="button" aria-pressed={on[k]} aria-label={tip} title={tip} onClick={() => flip(k)}
            className={"ag ag-" + k + (on[k] ? " on" : "") + (busy ? " busy" : "") + (wait ? " wait" : "")}>
            {AGENT_LETTERS[k]}{busy > 1 ? <sup>{busy}</sup> : null}
          </button>
        );
      })}
    </div>
  );
}

export type View = "canvas" | "list" | "draw" | "review";
// paczka 66: „Losuj” to żółty przycisk na końcu pigułki (styl BR Tasks); draw: „Przegląd” i „Losuj” (przegląd zaległości) tylko na głównej kanwie (paczka 32 i 38); na telefonie pigułka pokazuje same ikony
export const ViewPill = ({ view, onView, draw }: { view: View; onView: (v: View) => void; draw?: boolean }) => (
  <div className={"gpill glass center" + (draw ? " vp3" : "")} role="tablist" aria-label="Widok">
    <button className={"seg" + (view === "canvas" ? " on" : "")} role="tab" aria-selected={view === "canvas"} aria-label="Kanwa" title="Kanwa" onClick={() => onView("canvas")}><Icon k="canvas" size={14} /><span className="vl">Kanwa</span></button>
    <button className={"seg" + (view === "list" ? " on" : "")} role="tab" aria-selected={view === "list"} aria-label="Lista" title="Lista" onClick={() => onView("list")}><Icon k="list" size={14} /><span className="vl">Lista</span></button>
    {draw ? <button className={"seg" + (view === "review" ? " on" : "")} role="tab" aria-selected={view === "review"} aria-label="Przegląd" title="Przegląd" onClick={() => onView("review")}><Icon k="review" size={14} /><span className="vl">Przegląd</span></button> : null}
    {draw ? <button className={"seg drawb" + (view === "draw" ? " on" : "")} role="tab" aria-selected={view === "draw"} aria-label="Losuj" title="Wylosuj coś dla mnie" onClick={() => onView("draw")}><Icon k="dice" size={14} /><span className="vl">Losuj</span></button> : null}
  </div>
);

// Paczka 61: górny pasek bez nachodzenia. Gdy lewa grupa, środkowy przełącznik widoków i prawa grupa (szukajka, agent) nie mieszczą się
// z odstępami, pasek dostaje klasę compact: Kafelek, Grupa, Ułóż, Cofnij i pozycje przełącznika pokazują same ikony (nazwa w dymku).
// Pomiar tylko przy zmianie rozmiaru (ResizeObserver) albo zawartości paska (MutationObserver), bez odpytywania. Za każdym razem
// sprawdza pełne napisy (klasa zdjęta na chwilę, przed malowaniem ekranu), więc po poszerzeniu okna napisy wracają same.
// Szukajka najpierw się zwęża (do 160 px), dopiero potem napisy znikają.
const BAR_GAP = 10;   // odstęp między pigułkami w .pillbar
const SRCH_MIN = 160, SRCH_MAX = 440;   // szukajka: najwęższa i najszersza
type BarBox = { leftEnd: number; center: DOMRect | null; rightStart: number; srch: HTMLElement | null };
function measureBar(bar: HTMLElement): BarBox {
  const box = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && getComputedStyle(el).position !== "absolute" ? r : null; };
  let leftEnd = -Infinity, rightStart = Infinity, after = false, center: DOMRect | null = null, srch: HTMLElement | null = null;
  for (const el of Array.from(bar.children)) {
    if (el.classList.contains("sp")) { after = true; continue; }
    if (el.classList.contains("pl")) { for (const c of Array.from(el.children)) { const r = box(c); if (r) leftEnd = Math.max(leftEnd, r.right); } continue; }
    if (el.classList.contains("center")) { const r = el.getBoundingClientRect(); if (r.width > 0 && getComputedStyle(el).position === "absolute") center = r; continue; }
    if (!after) continue;
    if (el.classList.contains("srchw")) { srch = el as HTMLElement; continue; }   // szukajka ma zmienną szerokość: liczy się miejsce dla niej
    const r = box(el); if (r) rightStart = Math.min(rightStart, r.left);
  }
  return { leftEnd, center, rightStart, srch };
}
// miejsce na szukajkę między środkową pigułką (albo lewą grupą) a agentem; null = środkowej pigułki nie ma w tym układzie (telefon)
function srchSpace(m: BarBox, gap = BAR_GAP): number | null {
  if (!m.center || !m.srch || !Number.isFinite(m.rightStart)) return null;
  return m.rightStart - gap - (m.center.right + gap);
}
export function barCrowded(m: BarBox, gap = BAR_GAP): boolean {
  if (!m.center) return m.leftEnd + gap > m.rightStart + 0.5;
  const space = srchSpace(m, gap);
  return m.leftEnd + gap > m.center.left + 0.5 || (space !== null ? space < SRCH_MIN : m.center.right + gap > m.rightStart + 0.5);
}
function fitBar(bar: HTMLElement) {
  bar.classList.remove("compact");
  let m = measureBar(bar);
  if (barCrowded(m)) { bar.classList.add("compact"); m = measureBar(bar); }
  // szukajka zajmuje dokładnie wolne miejsce obok przełącznika widoków (160-440 px), więc nie wchodzi pod niego
  const space = srchSpace(m);
  if (m.srch) m.srch.style.width = space === null ? "" : Math.round(Math.max(SRCH_MIN, Math.min(SRCH_MAX, space))) + "px";
}
export function useFitBar(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const bar = ref.current; if (!bar) return;
    const check = () => fitBar(bar);
    const ro = new ResizeObserver(check);
    const watch = () => { ro.disconnect(); ro.observe(bar); bar.querySelectorAll(":scope > *, :scope > .pl > *, .zslot > *").forEach((el) => ro.observe(el)); };
    const mo = new MutationObserver(() => { watch(); check(); });
    mo.observe(bar, { childList: true, subtree: true });
    watch(); check();
    return () => { ro.disconnect(); mo.disconnect(); bar.classList.remove("compact"); };
  }, [ref]);
}

export function useView(key: string) {
  const [view, setView] = useState<View>("canvas");
  useEffect(() => { try { const v = localStorage.getItem("th-view-" + key); if (v === "list" || ((v === "draw" || v === "review") && key === "board")) setView(v); } catch { /* brak storage */ } }, [key]);
  const onView = (v: View) => { setView(v); try { localStorage.setItem("th-view-" + key, v); } catch { /* brak storage */ } };
  return { view, onView };
}

// logo z nazwą jest przyciskiem menu (menu rozwija się pod spodem; bez ptaszka, rozwinięte menu samo to pokazuje)
export function BrandButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button className="brand" type="button" aria-label="Menu" aria-haspopup="menu" aria-expanded={open} onClick={onClick}>
      <span className="logo"><Icon k="logo" size={12} sw={2} /></span><span className="ct">Task Hub</span>
    </button>
  );
}

// wstecz + tytuł ekranu: ten sam róg na każdym ekranie podrzędnym; bez onBack wraca do poprzedniej strony (albo na kanwę)
export function BackPill({ title, onBack, children }: { title?: string; onBack?: () => void; children?: ReactNode }) {
  const router = useRouter();
  const back = onBack ?? (() => { if (window.history.length > 1) router.back(); else router.push("/"); });
  return (
    <div className="gpill glass">
      <button className="icobtn" type="button" aria-label="Wstecz" title="Wstecz" onClick={back}><Icon k="back" size={15} sw={1.8} /></button>
      <span className="crumb">{children ?? <span className="ct">{title}</span>}</span>
    </div>
  );
}

// Kafelek i Grupa: narzędzia kanwy w górnym pasku, zaraz za pigułką powiększenia (paczka 30: róg zakryłaby karta na całą wysokość)
// paczka 40: na głównej kanwie obok nich „Ułóż” z listą gotowych układów (LayoutMenu)
export function MakePill({ tileTitle, groupTitle, onTile, onGroup, layout }: { tileTitle: string; groupTitle: string; onTile: () => void; onGroup: () => void; layout?: LayoutProps }) {
  return (
    <div className="gpill glass mkpill" role="toolbar" aria-label="Nowe na kanwie">
      <button className="icobtn mk" type="button" title={tileTitle} onClick={onTile}><Icon k="tile" size={18} />Kafelek</button>
      <button className="icobtn mk" type="button" title={groupTitle} onClick={onGroup}><Icon k="group" size={18} />Grupa</button>
      {layout ? <><span className="mksep" aria-hidden="true" /><LayoutMenu {...layout} /></> : null}
    </div>
  );
}

// „Ułóż” (paczka 40, wersja A „Lista z opisem”): przycisk rozwija listę gotowych układów; każdy ma krótki opis, ostatnio użyty ma ptaszek.
// Wybór od razu układa kanwę (bez agenta), poprzednie grupy znikają, a „Cofnij” przez chwilę przywraca stary układ.
type LayoutProps = { current: PresetKey | null; onPick: (key: PresetKey) => void };
export function LayoutItems({ current, onPick }: LayoutProps) {
  return (
    <>
      {PRESETS.map((l) => (
        <button key={l.key} className={"mi lay" + (l.key === current ? " cur" : "")} role="menuitemradio" aria-checked={l.key === current} type="button" onClick={() => onPick(l.key)}>
          <span><b>{l.name}</b><small>{l.desc}</small></span>{l.key === current ? <Icon k="check" size={14} sw={2} /> : null}
        </button>
      ))}
    </>
  );
}
function LayoutMenu({ current, onPick }: LayoutProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const r = btn.current?.getBoundingClientRect();
    if (r) setPos({ left: Math.max(16, Math.min(r.left - 6, window.innerWidth - 316)), top: r.bottom + 10 });
    const close = (e: Event) => { if (!(e.target as HTMLElement).closest?.(".laymenu, .laybtn")) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <>
      <button ref={btn} className={"icobtn mk laybtn" + (open ? " on" : "")} type="button" title="Ułóż kafelki gotowym układem" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon k="layout" size={16} />Ułóż<span className="laychev"><Icon k="chev" size={10} sw={2.2} /></span>
      </button>
      {open ? createPortal(
        <div className="zmenu laymenu glass" role="menu" aria-label="Układy kanwy" style={{ position: "fixed", left: pos.left, top: pos.top }} onPointerDown={(e) => e.stopPropagation()}>
          <LayoutItems current={current} onPick={(k) => { setOpen(false); onPick(k); }} />
          <hr />
          <p className="layhint">Poprzednie grupy znikną. „Cofnij” przywróci stary układ.</p>
        </div>, document.body) : null}
    </>
  );
}

// telefon: zamiast pigułki Kafelek/Grupa na dole jeden „+” w górnym pasku, rozwijany w dwie pozycje
export function AddButton({ tileLabel, groupLabel, onTile, onGroup, layout }: { tileLabel: string; groupLabel: string; onTile: () => void; onGroup: () => void; layout?: LayoutProps }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ right: 16, top: 0 });
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const r = btn.current?.getBoundingClientRect();
    if (r) setPos({ right: Math.max(16, window.innerWidth - r.right), top: r.bottom + 6 });
    const close = (e: Event) => { if (!(e.target as HTMLElement).closest?.(".addmenu, .addbtn")) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", key); };
  }, [open]);
  const pick = (f: () => void) => { setOpen(false); f(); };
  return (
    <div className="gpill glass addbtn">
      <button ref={btn} className="icobtn" type="button" aria-label="Dodaj" title="Dodaj" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}><Icon k="plus" size={16} sw={1.9} /></button>
      {open ? createPortal(
        <div className="addmenu zmenu glass" role="menu" style={{ position: "fixed", right: pos.right, top: pos.top }} onPointerDown={(e) => e.stopPropagation()}>
          <button className="mi" role="menuitem" type="button" onClick={() => pick(onTile)}><Icon k="tile" size={16} />{tileLabel}</button>
          <button className="mi" role="menuitem" type="button" onClick={() => pick(onGroup)}><Icon k="group" size={16} />{groupLabel}</button>
          {layout ? <><hr /><p className="layhead">Ułóż</p><LayoutItems current={layout.current} onPick={(k) => pick(() => layout.onPick(k))} /></> : null}
        </div>, document.body) : null}
    </div>
  );
}
