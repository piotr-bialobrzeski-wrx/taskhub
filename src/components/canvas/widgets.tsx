"use client";
// Drobne kontrolki kanwy: wybór priorytetu/projektu w menu, termin, dok czatu, pole nazwy, toast.
import { useFeedOff } from "./Queue";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { dayKey, fmtDateLong, fmtTime } from "@/lib/clock";
import { createPortal, useFormStatus } from "react-dom";
import { LEVELS } from "@/lib/priority";
import { loadChat, type ChatThreadVM, type ChatVM } from "@/app/actions";
import type { Queue } from "@/lib/auto";
import { workFoot, type FeedItem, type WorkBubble } from "@/lib/feed";
import { Activity, useMinutes } from "@/components/Activity";
import { draftKeyOf, readDraft, sendKeepingDraft, writeDraft, type Sent } from "@/lib/chat-draft";
import { fitTextarea, refitOnWidth } from "@/components/GrowTextarea";
import { CHAT_SIDE_MIN_VW, CHAT_W_DEFAULT, clampChatW, readChatSide, writeChatSide, type ChatMode } from "@/lib/chat-side";
import { Icon, Lvl, plural, projColor, type ProjectVM } from "./ui";
import { DUE_KIND_HINTS, DUE_KIND_LABELS, DUE_KINDS, presetOf, REPEAT_PRESETS, REPEAT_UNITS, repeatLabel, unitForm, type DueValue } from "@/lib/due";

// ---------- menu wyboru przy przycisku ----------
export type PickOption = { key: string; node: ReactNode; on?: boolean };
export function Picker({ cls, menuCls, trigger, options, onPick, title }: { cls: string; menuCls?: string; trigger: ReactNode; options: PickOption[]; onPick: (key: string) => void; title: string }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number }>({ left: 0, top: 0, width: 0 });
  useEffect(() => {
    if (!open) return;
    const r = btn.current!.getBoundingClientRect();
    setPos({ left: Math.min(r.left, window.innerWidth - Math.max(r.width, 160) - 16), top: r.bottom + 6, width: r.width });
    const close = (e: Event) => { if (!(e.target as HTMLElement).closest?.(".ppmenu")) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <>
      <button ref={btn} type="button" className={"pp " + cls} aria-haspopup="listbox" aria-expanded={open} title={title} aria-label={title} onPointerDown={(e) => e.stopPropagation()} onClick={() => setOpen((o) => !o)}>
        {trigger}<Icon k="chev" size={10} sw={2.2} />
      </button>
      {open ? createPortal(
        // w portalu: panel szczegółów ma backdrop-filter, więc byłby blokiem zawierającym dla position: fixed
        <div className={"ppmenu glass" + (menuCls ? " " + menuCls : "")} role="listbox" aria-label={title} style={{ position: "fixed", left: pos.left, top: pos.top, minWidth: menuCls ? undefined : pos.width }} onPointerDown={(e) => e.stopPropagation()}>
          {options.map((o) => (
            <button key={o.key} type="button" role="option" aria-selected={!!o.on} className={"pp-opt" + (o.on ? " on" : "")} onClick={() => { setOpen(false); onPick(o.key); }}>
              {o.node}{o.on ? <span className="ck"><Icon k="check" size={12} sw={2.2} /></span> : null}
            </button>
          ))}
        </div>, document.body) : null}
    </>
  );
}

export function PrioPicker({ base, eff, why, cls, label, onPick }: { base: number; eff?: number; why?: string; cls: "head" | "btn" | "boxed"; label?: boolean; onPick: (level: number) => void }) {
  const e = eff ?? base;
  const title = e !== base ? `Priorytet ${base}/5, pokazany ${e}/5. Kliknij, aby zmienić` : `Priorytet ${base}/5: ${LEVELS[base]}`;
  return (
    <Picker cls={cls} title={title} onPick={(k) => onPick(Number(k))}
      trigger={cls === "btn" && !label ? <>Priorytet</> : <Lvl base={base} eff={e} why={why} label={label ?? cls !== "btn"} />}
      options={[5, 4, 3, 2, 1].map((l) => ({ key: String(l), on: l === base, node: <Lvl base={l} eff={l} label /> }))} />
  );
}

export function ProjectPicker({ projects, value, cls, onPick }: { projects: ProjectVM[]; value: string | null; cls: "btn" | "boxed"; onPick: (id: string | null) => void }) {
  const cur = projects.find((p) => p.id === value) ?? null;
  return (
    <Picker cls={cls} title="Projekt" onPick={(k) => onPick(k === "" ? null : k)}
      trigger={cls === "btn" ? <>Projekt</> : cur ? <><span className="pdot" style={{ ["--c" as string]: projColor(cur.color) }} />{cur.name}</> : <>Bez projektu</>}
      options={[{ key: "", on: !cur, node: <span>Bez projektu</span> }, ...projects.map((p) => ({ key: p.id, on: p.id === value, node: <><span className="pdot" style={{ ["--c" as string]: projColor(p.color) }} />{p.name}</> }))]} />
  );
}

// Kontrolka terminu zadania i kroku (paczka 40): jeden przycisk, pod nim okienko z rodzajem terminu („Zrób do” = najpóźniejsza data,
// „W dniu” = konkretny dzień), datą i powtarzaniem jak w Google Calendar (nie, co tydzień, co miesiąc, własny odstęp: co N dni, tygodni, miesięcy).
// Każda zmiana zapisuje się od razu. Termin jest opcjonalny: puste pole mówi „Bez terminu” (samo <input type="date"> w Safari pokazuje wtedy
// dzisiejszą datę, jakby była ustawiona), × czyści termin razem z powtarzaniem.
export function DueControl({ value, onChange, min, of = "zadania" }: { value: DueValue; onChange: (v: DueValue) => void; min?: string; of?: "zadania" | "kroku" }) {
  const [v, setV] = useState(value);
  const sig = JSON.stringify(value);
  useEffect(() => setV(value), [sig]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  useEffect(() => {
    if (!open) return;
    const r = btn.current!.getBoundingClientRect();
    setPos({ left: Math.max(16, Math.min(r.left, window.innerWidth - 300 - 16)), top: r.bottom + 6 });
    const close = (e: Event) => { const el = e.target as HTMLElement; if (!el.closest?.(".duemenu") && !el.closest?.(".date-in")) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", key); };
  }, [open]);
  const set = (p: Partial<DueValue>) => { const nv = { ...v, ...p }; setV(nv); onChange(nv); };
  const preset = custom ? "custom" : presetOf(v.repeat);
  const rep = v.repeat ?? { every: 2, unit: "week" as const };
  const label = v.due ? `${v.kind === "on" ? "W dniu" : "Do"} ${fmtDateLong(v.due + "T12:00")}` : "Bez terminu";
  return (
    <span className={"date-in" + (v.due ? "" : " unset")}>
      <button ref={btn} type="button" className="date-pick" aria-haspopup="dialog" aria-expanded={open} aria-label={v.due ? `Zmień termin ${of}` : `Ustaw termin ${of}`}
        title={v.due ? `${DUE_KIND_LABELS[v.kind]}: ${DUE_KIND_HINTS[v.kind]}${v.repeat ? `, powtarza się ${repeatLabel(v.repeat)}` : ""}` : `Termin ${of}: data, rodzaj i powtarzanie`}
        onPointerDown={(e) => e.stopPropagation()} onClick={() => { setCustom(false); setOpen((o) => !o); }}>
        {label}{v.repeat ? <span className="due-rep" title={`Powtarza się ${repeatLabel(v.repeat)}`}><Icon k="repeat" size={12} sw={1.8} />{repeatLabel(v.repeat)}</span> : null}
      </button>
      {v.due || v.repeat ? <button type="button" className="date-clear" aria-label="Usuń termin" title="Bez terminu i bez powtarzania" onClick={() => { setOpen(false); set({ due: null, repeat: null }); }}><Icon k="x" size={12} /></button> : null}
      {open ? createPortal(
        <div className="duemenu ppmenu glass" role="dialog" aria-label={`Termin ${of}`} style={{ position: "fixed", left: pos.left, top: pos.top }} onPointerDown={(e) => e.stopPropagation()}>
          <div className="due-kind" role="radiogroup" aria-label="Rodzaj terminu">
            {DUE_KINDS.map((k) => (
              <button key={k} type="button" role="radio" aria-checked={v.kind === k} className={v.kind === k ? "on" : ""} title={DUE_KIND_HINTS[k]} onClick={() => set({ kind: k })}>{DUE_KIND_LABELS[k]}</button>
            ))}
          </div>
          <div className="due-hint">{DUE_KIND_HINTS[v.kind]}</div>
          <input className="in due-date" type="date" aria-label="Data" value={v.due ?? ""} min={min} onChange={(e) => set({ due: e.currentTarget.value || null })} />
          <div className="lbl">Powtarzaj</div>
          <div className="due-rep-opts" role="radiogroup" aria-label="Powtarzanie">
            {REPEAT_PRESETS.map((p) => (
              <button key={p.key} type="button" role="radio" aria-checked={preset === p.key} className={"pp-opt" + (preset === p.key ? " on" : "")} onClick={() => { setCustom(false); set({ repeat: p.repeat }); }}>
                <span>{p.label}</span>{preset === p.key ? <span className="ck"><Icon k="check" size={12} sw={2.2} /></span> : null}
              </button>
            ))}
            <button type="button" role="radio" aria-checked={preset === "custom"} className={"pp-opt" + (preset === "custom" ? " on" : "")} onClick={() => { setCustom(true); set({ repeat: rep }); }}>
              <span>Własny odstęp</span>{preset === "custom" ? <span className="ck"><Icon k="check" size={12} sw={2.2} /></span> : null}
            </button>
          </div>
          {preset === "custom" ? (
            <div className="due-custom">
              <span>co</span>
              <input className="in num" type="number" min={1} max={365} aria-label="Co ile" value={rep.every}
                onChange={(e) => { const n = Math.round(Number(e.currentTarget.value)); if (n >= 1 && n <= 365) set({ repeat: { ...rep, every: n } }); }} />
              <span className="due-kind due-unit" role="radiogroup" aria-label="Jednostka">
                {REPEAT_UNITS.map((u) => <button key={u} type="button" role="radio" aria-checked={rep.unit === u} className={rep.unit === u ? "on" : ""} onClick={() => set({ repeat: { ...rep, unit: u } })}>{unitForm(u, rep.every)}</button>)}
              </span>
            </div>
          ) : null}
          {v.repeat && !v.due ? <div className="due-hint">Ustaw datę: od niej liczy się powtarzanie.</div> : null}
        </div>, document.body) : null}
    </span>
  );
}

// ---------- dok: jedno pole, rośnie do 6 linii, Enter wysyła; załączniki z dysku, ze schowka (Ctrl+V) i przeciągnięte ----------
const MAX_FILE = 4 * 1024 * 1024;   // limit treści żądania na Vercelu (4,5 MB)
type Att = { key: string; file: File; preview: string | null };
const extOf = (name: string) => (name.includes(".") ? name.split(".").pop()!.slice(0, 4).toUpperCase() : "PLIK");

// duże grafiki (zrzuty ekranu bywają po kilka MB) zmniejszamy w przeglądarce: mieszczą się w limicie i są tańsze dla agenta
async function shrinkImage(file: File): Promise<File> {
  if (!/^image\/(png|jpeg|webp|bmp|tiff)$/.test(file.type) || file.size < 700_000) return file;
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 1800 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement("canvas"); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
    cv.getContext("2d")!.drawImage(bmp, 0, 0, cv.width, cv.height); bmp.close();
    let blob = await new Promise<Blob | null>((res) => cv.toBlob(res, "image/webp", 0.86));
    if (!blob || blob.type !== "image/webp") blob = await new Promise<Blob | null>((res) => cv.toBlob(res, "image/jpeg", 0.88));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[a-z0-9]+$/i, "") + (blob.type === "image/webp" ? ".webp" : ".jpg"), { type: blob.type });
  } catch { return file; }
}

// ---------- historia rozmowy: szkło nad kanwą, dok zostaje widoczny i działa; wpisy dosunięte do dołu (najnowsze przy polu), starsze wyżej ----------
// Każda wiadomość Piotra ma pod dymkiem linię stanu liczoną na bieżąco: czeka (kto ją weźmie i kiedy), w pracy (kropki i minuty), „Odpowiedź 12:52” (klik przewija do odpowiedzi).
// Przy kilku wiadomościach w kolejce jedna wspólna linia pod ostatnią, wcześniejsze dostają znacznik „w kolejce”.
type Msg = ChatVM;
const CHAT_PAGE = 50;   // tyle wpisów na stronę zwraca loadChat
// dni i godziny w czasie polskim (zegar w src/lib/clock), żeby „Dziś” i „11:26” zgadzały się z tym, co Piotr widzi na komputerze
const dayOf = (iso: string) => dayKey(iso);
const dayLabel = (iso: string) => {
  const now = new Date(), d = dayOf(iso);
  return d === dayKey(now) ? "Dziś" : d === dayKey(new Date(now.getTime() - 864e5)) ? "Wczoraj" : fmtDateLong(iso);
};
const timeOf = (iso: string) => fmtTime(iso);

// zamykanie: X u góry, ikona w doku (ta sama, która otworzyła), klik obok kolumny, Esc.
// version: zmienia się, gdy serwer ma nową odpowiedź albo inny stan kolejki (puls strony) → historia dociąga najnowsze wpisy bez zamykania
// inline (paczka 52): historia w panelu czatu po lewej w widoku kroku: bez szkła na cały ekran, bez zamykania klikiem obok i Esc (Esc zamyka krok)
// stepId (paczka 57): wątek kroku (id) albo samego zadania (null); w wątku zadania nad wpisami stoją skróty do wątków kroków (stepName: numer i nazwa, onStep: otwiera krok)
export type StepName = (id: string) => { label: string; title: string } | null;
export function ChatHistory({ taskId, stepId, title, onClose, queue = null, version = "", inline = false, head = null, stepName, onStep }: { taskId: string | null; stepId?: string | null; title: string; onClose: () => void; queue?: Queue | null; version?: string; inline?: boolean; head?: ReactNode; stepName?: StepName; onStep?: (id: string) => void }) {
  const [msgs, setMsgs] = useState<Msg[] | null>(null);
  const [threads, setThreads] = useState<ChatThreadVM[]>([]);
  const [q, setQ] = useState<Queue | null>(queue);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  // przewinięcie po wczytaniu: na sam dół (pierwsze otwarcie) albo tak, żeby starsze wpisy nie przesunęły tego, co było widać;
  // ustawiane w useLayoutEffect, zanim przeglądarka pokaże nową listę (requestAnimationFrame bywało za późno i historia otwierała się na górze)
  const pend = useRef<{ keep: number | null } | null>(null);
  useLayoutEffect(() => {
    const p = pend.current, e = list.current; if (!p || !e) return;
    pend.current = null;
    e.scrollTop = p.keep != null ? e.scrollHeight - p.keep : e.scrollHeight;
  }, [msgs]);
  const load = async (before: string | null) => {
    setBusy(true);
    try {
      const el = list.current, keep = before && el ? el.scrollHeight - el.scrollTop : null;
      const r = await loadChat(taskId, before, stepId);
      pend.current = { keep };
      setMsgs((m) => (before ? [...r.msgs, ...(m ?? [])] : r.msgs)); setMore(r.msgs.length >= CHAT_PAGE); setQ(r.queue);
      if (r.threads) setThreads(r.threads);
    } finally { setBusy(false); }
  };
  // nowe wpisy bez zamykania historii: najnowsza strona zastępuje końcówkę listy; przewinięcie zostaje, chyba że Piotr był na dole
  const refresh = async () => {
    const el = list.current;
    const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    const keep = el && !atBottom ? el.scrollHeight - el.scrollTop : null;
    const r = await loadChat(taskId, null, stepId);
    pend.current = { keep };
    setMsgs((m) => { const first = r.msgs[0]?.createdAt ?? ""; return [...(m ?? []).filter((x) => x.createdAt < first), ...r.msgs]; }); setQ(r.queue);
    if (r.threads) setThreads(r.threads);
  };
  const first = useRef(true);
  // inny wątek (otwarty inny krok albo powrót do zadania): lista od nowa
  useEffect(() => { setMsgs(null); setThreads([]); void load(null); }, [taskId, stepId]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (first.current) { first.current = false; return; } void refresh(); }, [version]);   // eslint-disable-line react-hooks/exhaustive-deps
  const flash = (id: string) => { const el = document.getElementById("hm-" + id); if (!el) return; el.scrollIntoView({ block: "center", behavior: "smooth" }); el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); };
  // odpowiedź na wiadomość Piotra: ta, która ją wymienia w swoich answers, inaczej pierwsza odpowiedź agenta po chwili załatwienia
  const answerOf = (m: Msg, all: Msg[]) => all.find((a) => a.role === "agent" && a.answers?.includes(m.id)) ?? (m.answeredAt ? all.find((a) => a.role === "agent" && a.createdAt >= m.answeredAt!) ?? null : null);
  const stateLine = (m: Msg, all: Msg[], lastPending: string | null) => {
    if (m.role !== "user" || m.ask) return null;
    if (m.withdrawn) return <span className="hm-s">Wycofana z kolejki {timeOf(m.answeredAt!)}</span>;
    if (m.answeredAt) {
      const a = answerOf(m, all);
      // paczka 68: odpowiedź w innym wątku: odnośnik do niej zamiast kopii w tym wątku
      if (!a && m.answerIn) {
        const at = m.answerIn, name = at.stepId ? stepName?.(at.stepId) : null;
        return name && onStep ? <button type="button" className="hm-s ok" onClick={() => onStep(at.stepId!)} title={`Otwórz krok ${name.label} ${name.title}`}>Odpowiedź w kroku {name.label} · {timeOf(at.at)}</button>
          : <span className="hm-s ok">Odpowiedź {at.stepId ? "w innym kroku" : "w rozmowie zadania"} · {timeOf(at.at)}</span>;
      }
      return a ? <button type="button" className="hm-s ok" onClick={() => flash(a.id)} title="Pokaż odpowiedź">Odpowiedź {timeOf(a.createdAt)}</button> : <span className="hm-s ok">Odpowiedź {timeOf(m.answeredAt)}</span>;
    }
    if (m.id !== lastPending) return <span className="hm-s wait"><i className="pulse" aria-hidden="true" />w kolejce</span>;
    if (!q) return <span className="hm-s wait"><i className="pulse" aria-hidden="true" />Czeka na odpowiedź</span>;
    const label = q.n === 1 ? q.short : q.text;
    return q.activity ? <span className="hm-s wait"><Activity text={q.activity.text} detail={q.activity.detail} since={q.activity.since} who={label + " ·"} /></span> : <span className="hm-s wait"><i className="pulse" aria-hidden="true" />{label}</span>;
  };
  useEffect(() => { if (inline) return; const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); }; document.addEventListener("keydown", key); return () => document.removeEventListener("keydown", key); }, [onClose, inline]);
  return (
    <div className={inline ? "hist inline" : "hist glass"} role={inline ? "region" : "dialog"} aria-label={title} onPointerDown={(e) => e.stopPropagation()} onClick={inline ? undefined : (e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="hist-col">
        <div className="hist-h"><b>{title}</b><span className="sp" />{head}{inline
          ? <button className="icobtn" type="button" aria-label="Schowaj historię" title="Schowaj historię" onClick={onClose}><Icon k="x" size={13} sw={2} /></button>
          : <button className="icobtn" type="button" aria-label="Zamknij historię" title="Zamknij (Esc)" onClick={onClose}><Icon k="x" size={13} sw={2} /></button>}</div>
        {(() => {
          // skróty do wątków kroków (tylko w wątku zadania): numer kroku, ile wpisów, kropka, gdy wiadomość Piotra czeka; klik otwiera krok z jego wątkiem
          const known = stepId === null && stepName && onStep ? threads.map((x) => ({ ...x, name: stepName(x.stepId) })).filter((x) => x.name) : [];
          if (!known.length) return null;
          return (
            <div className="hist-threads" role="group" aria-label="Rozmowy w krokach">
              <span className="ht-l">W krokach</span>
              {known.map((x) => (
                <button key={x.stepId} type="button" className={"ht" + (x.pending ? " wait" : "")} title={`${x.name!.label} ${x.name!.title} · ${x.n} ${plural(x.n, "wpis", "wpisy", "wpisów")} · ostatni ${dayLabel(x.lastAt) === "Dziś" ? timeOf(x.lastAt) : dayLabel(x.lastAt)}`} onClick={() => onStep!(x.stepId)}>
                  {x.pending ? <i className="pulse" aria-hidden="true" /> : null}<b>{x.name!.label}</b><span className="ht-t">{x.name!.title}</span><span className="ht-n">{x.n}</span>
                </button>
              ))}
            </div>
          );
        })()}
        <div ref={list} className="hist-b">
          <div className="hist-list">
            {msgs === null ? <p className="sub" style={{ textAlign: "center" }}>Wczytuję…</p> : !msgs.length ? <p className="sub" style={{ textAlign: "center" }}>{stepId ? "Jeszcze nie było rozmowy o tym kroku." : "Jeszcze nie było tu rozmowy."}</p> : (
              <>
                {more ? <button className="btn" type="button" style={{ alignSelf: "center" }} disabled={busy} onClick={() => load(msgs[0].createdAt)}>{busy ? "Wczytuję…" : "Starsze wpisy"}</button> : null}
                {(() => { const pendingIds = msgs.filter((m) => m.role === "user" && !m.answeredAt).map((m) => m.id); const lastPending = pendingIds[pendingIds.length - 1] ?? null; return msgs.map((m, i) => (
                  <Fragment key={m.id}>
                    {i === 0 || dayOf(m.createdAt) !== dayOf(msgs[i - 1].createdAt) ? <div className="hm-day">{dayLabel(m.createdAt)}</div> : null}
                    <div id={"hm-" + m.id} className={"hm " + m.role + (m.role === "user" && !m.answeredAt ? " q" : "") + (m.ask === "q" ? " ask" : "")}>
                      {m.ask === "q" ? <span className="hm-ask">Pytanie od Claude</span> : null}
                      <div className="hm-b">{m.text}{m.why ? <span className="hm-why">{m.why}</span> : null}</div>
                      <span className="hm-t">{m.role === "agent" ? "Claude · " : m.ask === "a" ? "Twoja odpowiedź · " : ""}{timeOf(m.createdAt)}</span>
                      {stateLine(m, msgs, lastPending)}
                    </div>
                  </Fragment>
                )); })()}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// podgląd grafik dodanych do pola czatu (paczka 19): duża grafika na rozmytym tle, kosz jak w polu, strzałki przy więcej niż jednej grafice;
// Esc zamyka, ← i → przechodzą między grafikami, klik obok grafiki zamyka
function ImageView({ items, current, onPick, onClose, onRemove }: { items: Att[]; current: string; onPick: (key: string) => void; onClose: () => void; onRemove: (key: string) => void }) {
  const i = Math.max(0, items.findIndex((a) => a.key === current));
  const a = items[i];
  const many = items.length > 1;
  const go = (d: number) => onPick(items[(i + d + items.length) % items.length].key);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
      else if (many && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); e.stopPropagation(); go(e.key === "ArrowLeft" ? -1 : 1); }
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  });
  return createPortal(
    <div className="imgview" role="dialog" aria-modal="true" aria-label={"Podgląd: " + a.file.name} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="iv-bar glass">
        <span className="iv-name" title={a.file.name}>{a.file.name}</span>
        {many ? <span className="iv-count">{i + 1} z {items.length}</span> : null}
        <button className="icobtn" type="button" aria-label={"Usuń " + a.file.name} title="Usuń" onClick={() => onRemove(a.key)}><Icon k="trash" size={15} sw={1.7} /></button>
        <button className="icobtn" type="button" aria-label="Zamknij podgląd" title="Zamknij (Esc)" onClick={onClose}><Icon k="x" size={13} sw={2} /></button>
      </div>
      <img className="iv-img" src={a.preview!} alt={a.file.name} onClick={(e) => e.stopPropagation()} />
      {many ? <>
        <button className="iv-nav prev glass" type="button" aria-label="Poprzednia grafika" title="Poprzednia (←)" onClick={() => go(-1)}><Icon k="chevL" size={18} sw={1.9} /></button>
        <button className="iv-nav next glass" type="button" aria-label="Następna grafika" title="Następna (→)" onClick={() => go(1)}><Icon k="chevR" size={18} sw={1.9} /></button>
      </> : null}
    </div>, document.body);
}

function DockInner({ placeholder, busyText, atts, err, onFiles, onRemove, onDone, onFailed, hist, onHistory, draftKey, sent, side = false }: { placeholder: string; busyText: string; atts: Att[]; err: string | null; onFiles: (files: File[]) => void; onRemove: (key: string) => void; onDone: () => void; onFailed: () => void; hist: boolean; onHistory: () => void; draftKey: string; sent: { current: Sent | null }; side?: boolean }) {
  const { pending } = useFormStatus();
  const ta = useRef<HTMLTextAreaElement>(null);
  const pick = useRef<HTMLInputElement>(null);
  // wysokość od 34 do 168 px (min-height i max-height w CSS); pomiar bez paska przewijania, tekst od lewej krawędzi
  const grow = () => { if (ta.current) fitTextarea(ta.current); };
  useEffect(() => { const el = ta.current; return el ? refitOnWidth(el, grow) : undefined; }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  // inne miejsce czatu: pole pokazuje jego szkic (tekst poprzedniego miejsca jest już zapisany przy każdym wpisaniu)
  useEffect(() => { if (ta.current) { ta.current.value = readDraft(draftKey); grow(); } }, [draftKey]);
  // wysłanie: pole puste od razu (szkic znika już w sendKeepingDraft); gdy się nie uda, tekst i załączniki wracają
  // (React po akcji sam czyści pola formularza, więc tekst wraca dopiero tutaj, po tym czyszczeniu)
  const wasPending = useRef(false);
  useEffect(() => {
    const el = ta.current;
    if (pending) { wasPending.current = true; if (el) { el.value = ""; grow(); } return; }
    if (!wasPending.current) return;
    wasPending.current = false;
    const s = sent.current; sent.current = null;
    if (s?.failed) { if (el) { el.value = s.text; grow(); } onFailed(); return; }
    if (el) { el.value = ""; grow(); }
    onDone();
  }, [pending]);   // eslint-disable-line react-hooks/exhaustive-deps
  const canSend = () => !!ta.current?.value.trim() || atts.length > 0;
  const [view, setView] = useState<string | null>(null);   // klucz grafiki otwartej w podglądzie
  const imgs = atts.filter((a) => a.preview);
  return (
    <>
      {view && imgs.some((a) => a.key === view) ? <ImageView items={imgs} current={view} onPick={setView} onClose={() => setView(null)}
        onRemove={(key) => { const i = imgs.findIndex((a) => a.key === key); const rest = imgs.filter((a) => a.key !== key); setView(rest.length ? rest[Math.min(i, rest.length - 1)].key : null); onRemove(key); }} /> : null}
      {atts.length ? (
        <div className="att">{atts.map((a) => (
          <span key={a.key} className="att-item" title={a.file.name}>
            {a.preview
              ? <button type="button" className="att-open" aria-label={"Podgląd " + a.file.name} title="Podgląd" onClick={() => setView(a.key)}><img src={a.preview} alt="" /><span>{a.file.name}</span></button>
              : <><span className="ph">{extOf(a.file.name)}</span><span>{a.file.name}</span></>}
            <button type="button" aria-label={"Usuń " + a.file.name} title="Usuń" onClick={() => onRemove(a.key)}><Icon k="trash" size={12} sw={1.8} /></button>
          </span>
        ))}</div>
      ) : null}
      {err ? <div className="att-err">{err}</div> : null}
      <div className="dock-row">
        <button className="icobtn" type="button" aria-label="Dodaj plik lub grafikę" title="Dodaj plik lub grafikę (albo wklej Ctrl+V / przeciągnij tutaj)" disabled={pending} onClick={() => pick.current?.click()}><Icon k="clip" size={15} sw={1.7} /></button>
        <input ref={pick} type="file" multiple onChange={(e) => { onFiles([...(e.currentTarget.files ?? [])]); e.currentTarget.value = ""; }} />
        <div className="dock-field"><textarea ref={ta} name="text" rows={1} wrap="soft" placeholder={pending ? busyText : placeholder} aria-label="Wiadomość" disabled={pending} onInput={(e) => { grow(); writeDraft(draftKey, e.currentTarget.value); }}
          onPaste={(e) => { const files = [...e.clipboardData.files]; if (!files.length) return; if (!e.clipboardData.getData("text/plain")) e.preventDefault(); onFiles(files); }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (canSend()) e.currentTarget.form?.requestSubmit(); } }} /></div>
        {side
          ? <button className={"icobtn" + (hist ? " on" : "")} type="button" aria-label={hist ? "Schowaj historię" : "Pokaż historię"} title={hist ? "Schowaj historię" : "Pokaż historię"} aria-pressed={hist} onClick={onHistory}><Icon k="history" size={15} sw={1.7} /></button>
          : <button className={"icobtn" + (hist ? " on" : "")} type="button" aria-label={hist ? "Zamknij historię" : "Historia rozmowy"} title={hist ? "Zamknij historię" : "Historia rozmowy"} aria-pressed={hist} onClick={onHistory}><Icon k={hist ? "x" : "history"} size={hist ? 13 : 15} sw={hist ? 2 : 1.7} /></button>}
        <button className="send" type="submit" aria-label="Wyślij" disabled={pending}><Icon k="send" size={14} sw={1.9} /></button>
      </div>
    </>
  );
}
// szeroki ekran (od 861 px): tylko tam czat w widoku kroku staje po lewej; na telefonie zostaje warstwą nad szufladą kroku
function useWide(): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${CHAT_SIDE_MIN_VW}px)`);
    const set = () => setWide(mq.matches); set();
    mq.addEventListener("change", set); return () => mq.removeEventListener("change", set);
  }, []);
  return wide;
}

// side (paczka 52): widok kroku. Na szerokim ekranie czat to panel po lewej na całą wysokość obok kartki: historia u góry, pole na dole.
// Ikona historii w polu chowa i pokazuje historię (schowana = zostaje samo pole w lewym dolnym rogu, kartka wraca na całą szerokość).
// Prawą krawędź panelu da się przeciągnąć (podwójny klik wraca do 380 px); szerokość i stan pokazany/schowany zapamiętuje przeglądarka.
// --chat-w trafia na .app, a tryb panelu (onSideMode: side / dock / null) strona wpisuje w className .app (appClass z lib/chat-side),
// żeby kartka (.detail) i dymki ustawiły się obok panelu w każdej kolejności otwierania (paczka 77).
// head (krok 04): licznik kolejki Claude w nagłówku czatu po lewej; onSideOpen mówi stronie, czy panel z historią jest otwarty (wtedy pigułka kolejki z rogu znika)
// paczka 68 (wersja A „Rozmowa z boku”): ask = pytanie Claude na dole wątku, nad polem (albo pasek „Claude pyta w kroku …” w innym kroku);
// reply = pole odpowiada na to pytanie (napis nad polem, × wraca do zwykłej wiadomości). Jedno pole na ekranie, bez osobnego okna pytania.
export type DockReply = { questionId: string; label: string };
export function Dock({ action, taskId, stepId = null, placeholder, busyText, context, historyTitle, queue = null, version = "", side: sideAsked = false, head = null, onSideOpen, onSideMode, stepName, onStep, ask = null, reply = null }: { action: (fd: FormData) => Promise<void>; taskId: string | null; stepId?: string | null; placeholder: string; busyText: string; context?: ReactNode; historyTitle?: string; queue?: Queue | null; version?: string; side?: boolean; head?: ReactNode; onSideOpen?: (open: boolean) => void; onSideMode?: (mode: ChatMode) => void; stepName?: StepName; onStep?: (id: string) => void; ask?: ReactNode; reply?: DockReply | null }) {
  const form = useRef<HTMLFormElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const wide = useWide();
  const side = sideAsked && wide;
  const [overlay, setOverlay] = useState(false);   // historia jako szkło na cały ekran (kanwa, telefon)
  const [sideOpen, setSideOpen] = useState(true);  // historia w panelu po lewej (widok kroku)
  const [chatW, setChatW] = useState(CHAT_W_DEFAULT);
  useEffect(() => { const v = readChatSide(); setSideOpen(v.open); setChatW(clampChatW(v.w, window.innerWidth)); }, []);
  useEffect(() => { setOverlay(false); }, [side]);   // historia ze szkłem nie wraca sama po zamknięciu kroku
  const hist = side ? sideOpen : overlay;
  useEffect(() => { onSideOpen?.(side && sideOpen); onSideMode?.(side ? (sideOpen ? "side" : "dock") : null); }, [side, sideOpen]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onSideMode?.(null), []);   // eslint-disable-line react-hooks/exhaustive-deps
  const setHist = (f: (h: boolean) => boolean) => {
    if (!side) { setOverlay(f); return; }
    setSideOpen((h) => { const n = f(h); writeChatSide({ open: n }); return n; });
  };
  // panel po lewej: szerokość na .app (kartka odsuwa się o --chat-w); klasa trybu idzie przez onSideMode do className strony;
  // przy zmianie okna szerokość wraca w granice
  useEffect(() => {
    const app = wrap.current?.closest<HTMLElement>(".app"); if (!app) return;
    app.style.setProperty("--chat-w", chatW + "px");
  }, [chatW]);
  useEffect(() => {
    if (!side) return;
    const fit = () => setChatW((w) => clampChatW(w, window.innerWidth));
    window.addEventListener("resize", fit); return () => window.removeEventListener("resize", fit);
  }, [side]);
  // przeciąganie prawej krawędzi panelu: szerokość na żywo, zapis po puszczeniu
  const drag = useRef<{ x: number; w: number } | null>(null);
  const onGripDown = (e: React.PointerEvent<HTMLDivElement>) => { e.stopPropagation(); e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, w: chatW }; };
  const onGripMove = (e: React.PointerEvent<HTMLDivElement>) => { const d = drag.current; if (d) setChatW(clampChatW(d.w + e.clientX - d.x, window.innerWidth)); };
  const onGripUp = () => { if (!drag.current) return; drag.current = null; setChatW((w) => { writeChatSide({ w }); return w; }); };
  const onGripKey = (e: React.KeyboardEvent) => {
    const d = e.key === "ArrowLeft" ? -20 : e.key === "ArrowRight" ? 20 : 0; if (!d) return;
    e.preventDefault(); setChatW((w) => { const n = clampChatW(w + d, window.innerWidth); writeChatSide({ w: n }); return n; });
  };
  const resetW = () => { const n = clampChatW(CHAT_W_DEFAULT, window.innerWidth); setChatW(n); writeChatSide({ w: n }); };
  const filesIn = useRef<HTMLInputElement>(null);
  const [atts, setAtts] = useState<Att[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  // wysokość doku trafia do --dock-h, żeby pasek zaznaczenia, toast i karta odpowiedzi leżały nad nim
  useEffect(() => {
    const el = form.current; if (!el) return;
    const app = el.closest<HTMLElement>(".app");
    const set = () => app?.style.setProperty("--dock-h", el.offsetHeight + "px");
    set();
    const ro = new ResizeObserver(set); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // ukryte pole formularza dostaje aktualną listę plików; tak trafiają do akcji serwera razem z tekstem
  useEffect(() => { const dt = new DataTransfer(); atts.forEach((a) => dt.items.add(a.file)); if (filesIn.current) filesIn.current.files = dt.files; }, [atts]);
  useEffect(() => { if (!err) return; const t = setTimeout(() => setErr(null), 4500); return () => clearTimeout(t); }, [err]);
  const addFiles = async (files: File[]) => {
    const out: Att[] = [];
    for (const f0 of files.slice(0, 8)) {
      const f = await shrinkImage(f0);
      if (f.size > MAX_FILE) { setErr(`„${f.name}” jest za duży (maks. 4 MB).`); continue; }
      out.push({ key: crypto.randomUUID(), file: f, preview: f.type.startsWith("image/") ? URL.createObjectURL(f) : null });
    }
    if (out.length) setAtts((prev) => [...prev, ...out].slice(0, 8));
  };
  const remove = (key: string) => setAtts((prev) => { prev.filter((a) => a.key === key).forEach((a) => { if (a.preview) URL.revokeObjectURL(a.preview); }); return prev.filter((a) => a.key !== key); });
  const clear = () => setAtts((prev) => { if (!prev.length) return prev; prev.forEach((a) => { if (a.preview) URL.revokeObjectURL(a.preview); }); return []; });
  const sent = useRef<Sent | null>(null);
  const [replyOff, setReplyOff] = useState<string | null>(null);   // pytanie, przy którym Piotr wrócił do zwykłej wiadomości (×)
  const rep = reply && replyOff !== reply.questionId ? reply : null;
  const send = async (fd: FormData) => {
    const s = await sendKeepingDraft(action, fd, draftKeyOf(taskId, stepId));
    sent.current = s;
    if (s.failed) setErr("Nie udało się wysłać wiadomości. Tekst został w polu, spróbuj jeszcze raz.");
  };
  // historia jest rodzeństwem formularza w tym samym kontekście warstw: szkło pod dokiem, dok nad nim (pole dalej działa)
  return (
    <div ref={wrap} className={"dockwrap" + (side ? " side" + (hist ? " open" : "") : hist ? " hist-on" : "")}>
      {hist ? <ChatHistory taskId={taskId} stepId={taskId ? stepId : undefined} title={historyTitle ?? (taskId ? "Rozmowa w tym zadaniu" : "Rozmowa o wszystkich zadaniach")} onClose={() => setHist(() => false)} queue={queue} version={version} inline={side} head={side ? head : null} stepName={stepName} onStep={onStep} /> : null}
      {ask ? <div className="dock-ask">{ask}</div> : null}
      {side && hist ? <div className="chat-grip" role="separator" aria-orientation="vertical" aria-label="Szerokość czatu" aria-valuenow={chatW} tabIndex={0} title="Przeciągnij, żeby zmienić szerokość (podwójny klik: 380 px)"
        onPointerDown={onGripDown} onPointerMove={onGripMove} onPointerUp={onGripUp} onPointerCancel={onGripUp} onDoubleClick={resetW} onKeyDown={onGripKey} /> : null}
      <form ref={form} className={"dock glass" + (over ? " drop" : "")} action={send} autoComplete="off"
        onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setOver(true); } }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); void addFiles([...e.dataTransfer.files]); }}>
        <input type="hidden" name="taskId" value={taskId ?? ""} /><input type="hidden" name="stepId" value={stepId ?? ""} />
        <input ref={filesIn} type="file" name="files" multiple tabIndex={-1} aria-hidden="true" />
        {context ? <div className="ctxrow">{context}</div> : null}
        {rep ? <div className="ctxrow"><span className="dock-reply"><span>Odpowiedź na pytanie {rep.label}</span><button type="button" aria-label="Pisz zwykłą wiadomość" title="Pisz zwykłą wiadomość" onClick={() => setReplyOff(rep.questionId)}><Icon k="x" size={11} sw={2} /></button></span><input type="hidden" name="questionId" value={rep.questionId} /></div> : null}
        <DockInner placeholder={rep ? "Twoja odpowiedź…" : placeholder} busyText={busyText} atts={atts} err={err} onFiles={(f) => void addFiles(f)} onRemove={remove} onDone={clear} onFailed={() => setAtts((prev) => [...prev])} hist={hist} onHistory={() => setHist((h) => !h)} draftKey={draftKeyOf(taskId, stepId)} sent={sent} side={side} />
      </form>
    </div>
  );
}

// ---------- pole nazwy nowego kafelka / grupy ----------
export function Namer({ label, placeholder, onSubmit, onClose }: { label: string; placeholder: string; onSubmit: (name: string) => void; onClose: () => void }) {
  // pole nazwy rozwija się pod pigułką Kafelek/Grupa w górnym pasku; na telefonie (pigułki nie ma, jest „+”) zostaje na dole
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const r = document.querySelector(".mkpill")?.getBoundingClientRect();
    if (r && r.width) setAt({ left: Math.max(16, Math.min(r.left, window.innerWidth - 16 - Math.min(420, window.innerWidth - 32))), top: r.bottom + 8 });
  }, []);
  return (
    <form className={"namer glass" + (at ? " top" : "")} style={at ?? undefined} autoComplete="off" onPointerDown={(e) => e.stopPropagation()}
      onSubmit={(e) => { e.preventDefault(); const v = (new FormData(e.currentTarget).get("name") as string).trim(); if (v) onSubmit(v); }}>
      <input name="name" type="text" aria-label={label} placeholder={placeholder} autoFocus onKeyDown={(e) => { if (e.key === "Escape") onClose(); }} />
      <button className="btn primary" type="submit">Dodaj</button>
      <button className="icobtn" type="button" aria-label="Anuluj" onClick={onClose}><Icon k="x" size={12} sw={2} /></button>
    </form>
  );
}

// ---------- toast i wywołanie akcji z obsługą błędu ----------
export function useToast() {
  const [toast, setToast] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const show = (msg: string, ms = 2600) => { setToast(msg); if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => setToast(null), ms); };
  const run = async (fn: () => Promise<unknown>, ok?: string) => { try { await fn(); if (ok) show(ok); } catch (e) { show("Nie udało się: " + (e instanceof Error ? e.message : String(e)), 4000); } };
  return { toast, show, run };
}
export const Toast = ({ text }: { text: string | null }) => (text ? <div className="toast glass" role="status">{text}</div> : null);

// ---------- usuwanie z pytaniem w dymku pod ikoną kosza (wiersz się nie rozjeżdża, bez okna systemowego) ----------
// potwierdzenie usunięcia w dymku pod ikoną kosza (portal: lista ma własny scroll)
export function RemovePop({ label, question, onYes }: { label: string; question: string; onYes: () => void }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  useEffect(() => {
    if (!open) return;
    const r = btn.current!.getBoundingClientRect();
    setPos({ left: Math.min(r.right - 260, window.innerWidth - 276), top: r.bottom + 6 });
    const close = (e: Event) => { if (!(e.target as HTMLElement).closest?.(".ppmenu")) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <>
      <button ref={btn} className="icobtn" type="button" aria-label={label} title={label} aria-expanded={open} onClick={() => setOpen((o) => !o)}><Icon k="trash" size={14} sw={1.7} /></button>
      {open ? createPortal(
        <div className="ppmenu glass pop" role="dialog" aria-label={label} style={{ position: "fixed", left: pos.left, top: pos.top, width: 260 }} onPointerDown={(e) => e.stopPropagation()}>
          <span className="sub">{question}</span>
          <div className="row" style={{ gap: "var(--s-2)", justifyContent: "flex-end" }}>
            <button className="btn" type="button" onClick={() => setOpen(false)}>Anuluj</button>
            <button className="btn danger" type="button" onClick={() => { setOpen(false); onYes(); }}>Tak, usuń</button>
          </div>
        </div>, document.body) : null}
    </>
  );
}

// ---------- menu „⋮” w nagłówku karty (paczka 15, punkt 10): rzadkie akcje schowane, wyrównane do prawej; akcja z pytaniem pyta w tym samym dymku ----------
export type MoreItem = { label: string; danger?: boolean; confirm?: string; yes?: string; onPick: () => void };
export function MoreMenu({ label, items }: { label: string; items: MoreItem[] }) {
  const [open, setOpen] = useState(false);
  const [ask, setAsk] = useState<MoreItem | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  useEffect(() => {
    if (!open) { setAsk(null); return; }
    const r = btn.current!.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(r.right - 220, window.innerWidth - 228)), top: r.bottom + 6 });
    const close = (e: Event) => { if (!(e.target as HTMLElement).closest?.(".ppmenu") && !btn.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <>
      <button ref={btn} className="icobtn" type="button" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}><Icon k="more" size={14} sw={2.6} /></button>
      {open ? createPortal(
        ask ? (
          <div className="ppmenu glass pop" role="dialog" aria-label={ask.label} style={{ position: "fixed", left: pos.left, top: pos.top, width: 220 }} onPointerDown={(e) => e.stopPropagation()}>
            <span className="sub">{ask.confirm}</span>
            <div className="row" style={{ gap: "var(--s-2)", justifyContent: "flex-end" }}>
              <button className="btn" type="button" onClick={() => setOpen(false)}>Anuluj</button>
              <button className="btn danger" type="button" onClick={() => { setOpen(false); ask.onPick(); }}>{ask.yes ?? "Tak"}</button>
            </div>
          </div>
        ) : (
          <div className="ppmenu glass tmenu" role="menu" style={{ position: "fixed", left: pos.left, top: pos.top, minWidth: 180 }} onPointerDown={(e) => e.stopPropagation()}>
            {items.map((it, i) => <button key={i} type="button" role="menuitem" className={"pp-opt" + (it.danger ? " danger" : "")} onClick={() => { if (it.confirm) setAsk(it); else { setOpen(false); it.onPick(); } }}>{it.label}</button>)}
          </div>
        ), document.body) : null}
    </>
  );
}

// ---------- menu kafelka na prawy klik: te same akcje co pasek zaznaczenia, w miejscu kliknięcia (paczka 2, punkt 2) ----------
export type MenuItem = { label: string; danger?: boolean; onPick: () => void };
export function TileMenu({ at, items, onClose }: { at: { x: number; y: number }; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: at.x, top: at.y });
  useEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    const w = r?.width ?? 200, h = r?.height ?? 220;
    setPos({ left: Math.max(8, Math.min(at.x, window.innerWidth - w - 8)), top: Math.max(8, Math.min(at.y, window.innerHeight - h - 8)) });
    const close = (e: Event) => { if (!(e.target as HTMLElement).closest?.(".tmenu")) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", key); window.addEventListener("resize", onClose);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", key); window.removeEventListener("resize", onClose); };
  }, [at, onClose]);
  return createPortal(
    <div ref={ref} className="ppmenu glass tmenu" role="menu" style={{ position: "fixed", left: pos.left, top: pos.top }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it, i) => <button key={i} type="button" role="menuitem" className={"pp-opt" + (it.danger ? " danger" : "")} onClick={() => { onClose(); it.onPick(); }}>{it.label}</button>)}
    </div>, document.body);
}

// ---------- nazwa w wierszu: klik → pole w tym samym miejscu (Enter zapisuje, Esc cofa) ----------
export function InlineName({ name, label, onRename }: { name: string; label: string; onRename: (n: string) => void }) {
  const [edit, setEdit] = useState(false);
  if (!edit) return <button type="button" className="a-title p-name" title="Kliknij, aby zmienić nazwę" onClick={() => setEdit(true)}><span className="ct">{name}</span><Icon k="pen" size={12} sw={1.8} /></button>;
  const done = (v: string) => { setEdit(false); const n = v.trim(); if (n && n !== name) onRename(n); };
  // pole zajmuje dokładnie miejsce nazwy (ta sama szerokość i wysokość), więc reszta nagłówka stoi w miejscu
  return (
    <span className="a-title p-name edit">
      <input className="p-input" defaultValue={name} aria-label={label} autoFocus onFocus={(e) => e.currentTarget.select()}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); done(e.currentTarget.value); } else if (e.key === "Escape") { e.preventDefault(); setEdit(false); } }}
        onBlur={(e) => done(e.currentTarget.value)} />
    </span>
  );
}

// Lewy dolny róg: dymek wysłanej wiadomości (czeka na Claude, z „Następne” i „Wycofaj”) nad pigułką kolejki (paczka 18).
// Paczka 31 (wariant C dymków): odpowiedzi agenta nie stoją już stosem dymków z X; są na liście „Co się stało” w panelu kolejki
// (QueuePanel, events), a pigułka pokazuje ich licznik. items zostaje dla zgodności, ale nic tu nie rysuje.
// status (paczka 52, krok 04): status otwartego kroku w kolejce, tuż nad polem czatu
export function AgentFeed({ work = null, onStop, onStep, queue = null, status = null, onQueueNext, onWithdraw, className = "", style }: {
  items?: FeedItem[]; work?: WorkBubble | null; onStop?: (runId: string) => Promise<unknown> | void; stepLabel?: (stepId: string) => string | null; onStep?: (stepId: string) => void;
  queue?: ReactNode; status?: ReactNode; onQueueNext?: (key: string) => Promise<unknown> | void; onWithdraw?: () => Promise<unknown> | void; className?: string; style?: React.CSSProperties;
}) {
  const { off, hide } = useFeedOff();
  // dymek „wysłane” zamyka się X (klucz po wiadomości); dymek „Claude pracuje” nie powtarza pigułki kolejki (paczka 31, wariant A)
  const card = work && work.kind === "sent" && off && !off.has("w:" + work.id) ? work : null;
  // wysokość dymków trafia do --feed-h na .app: historia w panelu czatu po lewej (paczka 52) kończy się nad nimi
  const box = useRef<HTMLDivElement>(null);
  const shown = !!(card || queue || status);
  useEffect(() => {
    const el = box.current, app = el?.closest<HTMLElement>(".app"); if (!el || !app) return;
    const set = () => app.style.setProperty("--feed-h", el.offsetHeight + 12 + "px");
    set(); const ro = new ResizeObserver(set); ro.observe(el);
    return () => { ro.disconnect(); app.style.removeProperty("--feed-h"); };
  }, [shown]);
  if (!shown) return null;   // status i kolejka to elementy, które mogą same nic nie narysować; wtedy kolumna jest pusta (bez tła)
  return (
    <div ref={box} className={"feed " + className} style={style} role="log" aria-live="polite" aria-label="Claude: wiadomość i kolejka">
      {card ? <WorkCard b={card} onStop={onStop} onStep={onStep} onQueueNext={onQueueNext} onWithdraw={onWithdraw} onClose={() => { if (card.kind === "sent") hide(["w:" + card.id]); }} /> : null}
      {status}
      {queue}
    </div>
  );
}
// dymek pracy: „wysłane” (kropka, tytuł, cytat, „Ty · 19:41”, X) albo „Claude pracuje” (kropki, minuty, „Zatrzymaj”, cytat, co teraz, chipy kroków)
function WorkCard({ b, onStop, onStep, onQueueNext, onWithdraw, onClose }: { b: WorkBubble; onStop?: (runId: string) => Promise<unknown> | void; onStep?: (stepId: string) => void; onQueueNext?: (key: string) => Promise<unknown> | void; onWithdraw?: () => Promise<unknown> | void; onClose: () => void }) {
  const min = useMinutes(b.kind === "working" ? b.since : "");
  const [busy, setBusy] = useState(false);
  const act = async (fn?: () => Promise<unknown> | void) => { if (!fn) return; setBusy(true); try { await fn(); } finally { setBusy(false); } };
  // paczka 18: wiadomość czeka w kolejce agenta: „W kolejce: 2. z 4”, cytat, kto teraz pracuje (link), „Następne” i „Wycofaj”
  if (b.kind === "sent" && b.queue) {
    const q = b.queue;
    return (
      <div className="fb glass work wait">
        <div className="wk-h"><span className="dots still" aria-hidden="true"><i /><i /><i /></span><span className="wk-t">{b.title}</span></div>
        <div className="wk-q">{b.quote}</div>
        {q.nowTask ? <div className="wk-line">Claude kończy zadanie <a href={`/tasks/${q.nowTask.id}`}>„{q.nowTask.title}”</a></div> : null}
        <div className="ans-row">
          {q.pos > 1 && onQueueNext ? <button className="btn sm" type="button" disabled={busy} title="Przesuwa na pierwsze miejsce, po bieżącej pracy" onClick={() => act(() => onQueueNext(q.key))}>Następne</button> : <span className="q-first">następne w kolejce</span>}
          {onWithdraw ? <button className="btn sm" type="button" disabled={busy} title="Zabiera wiadomość z kolejki; zostaje w historii rozmowy" onClick={() => act(onWithdraw)}>Wycofaj</button> : null}
          <span className="ans-t">Ty · {b.at}</span>
        </div>
      </div>
    );
  }
  if (b.kind === "sent") return (
    <div className="fb glass work sent">
      <div className="wk-h"><i className="wk-dot" aria-hidden="true" />{b.title}</div>
      {b.line ? <div className="wk-line">{b.line}</div> : null}
      <div className="wk-q">{b.quote}</div>
      <div className="ans-row"><span className="ans-t">Ty · {b.at}</span></div>
      <button className="icobtn ans-x" type="button" aria-label="Zamknij" title="Zamknij" onClick={onClose}><Icon k="x" size={12} sw={2} /></button>
    </div>
  );
  return (
    <div className="fb glass work on">
      {/* paczka 15: bez stopki z urządzeniem i godziną (zostaje w podpowiedzi); „Zatrzymaj” w rzędzie nagłówka, po prawej */}
      <div className="wk-h" title={workFoot(b)}>
        <span className="dots" aria-hidden="true"><i /><i /><i /></span><span className="wk-t">{b.head ?? "Claude pracuje w tym zadaniu"}</span>{min !== null && min >= 1 ? <span className="act-m">{min} min</span> : null}
        {b.stoppable && onStop ? (
          <button className="btn sm ico" type="button" disabled={busy} title="Przerywa bieżącą pracę Claude na Macu. Wróci za 10 minut albo od razu, gdy napiszesz."
            onClick={async () => { setBusy(true); try { await onStop(b.runId); } finally { setBusy(false); } }}><Icon k="stop" size={12} sw={1.6} />{busy ? "Zatrzymuję…" : "Zatrzymaj"}</button>
        ) : null}
      </div>
      {b.quote ? <div className="wk-q">{b.quote}</div> : null}
      <div className="wk-now" aria-live="off">Teraz: {b.now}{b.detail ? <span className="act-d"> · {b.detail}</span> : null}</div>
      {b.chips.length ? (
        <div className="wk-chips">
          <span className="lbl">W tej pracy:</span>
          {b.chips.map((c) => <button key={c.id} type="button" className={"chip" + (c.now ? " now" : "")} title={`Otwórz krok ${c.label}`} onClick={() => onStep?.(c.id)}>{c.now ? <i className="d" style={{ ["--c" as string]: "var(--t-claude)" }} /> : null}<span>Krok {c.label}</span></button>)}
          {b.more ? <span className="chip">+{b.more}</span> : null}
        </div>
      ) : null}
    </div>
  );
}
