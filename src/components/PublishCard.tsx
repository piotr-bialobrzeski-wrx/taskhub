// Karta publikacji: trzyma razem dokąd poleci treść (aplikacja, kanał/adresat, konto z rejestru połączeń), jak będzie wyglądać po wysłaniu
// i przycisk decyzji. Zastępuje blok szkicu w panelu kroku; po wysłaniu zostaje jako zapis. Bez kolorów i logotypów aplikacji: tylko tokeny Task Hub.
// Opcje (paczka 10, punkt 3b/4): 2+ szkice w kroku to warianty tej samej rzeczy. Przed decyzją każda stoi we własnej karcie w siatce .cmp
// z własnym formularzem, linią miejsca i przyciskiem „Zatwierdź: Opcja X”; po wyborze karta pokazuje wybraną jak jeden szkic, a resztę zwija pod „Odrzucone wersje”.
import type { Block, Step, Task } from "@/lib/schema";
import { normalizeTool, openLabel, toolLabel } from "@/lib/schema";
import { ACTION, approveLabel, destHint, destOf, normUrl, REDO_STALE, targetLink, type Dest } from "@/lib/stepcard";
import { fileName } from "@/lib/safeurl";
import { fmtTime } from "@/lib/canvas/vm";
import { fmtDateTime } from "@/lib/clock";
import { toolColor } from "@/components/canvas/ui";
import { Icon } from "@/components/canvas/ui";
import { Facts, SourceDoc, Table } from "@/components/BlockRenderer";
import { ComparePair, CompareSide } from "@/components/ComparePair";
import { PendingButton } from "@/components/Pending";
import { RichField } from "@/components/RichField";
import { Markdown } from "@/lib/markdown";
import { AccountPicker, type StepConnection } from "@/components/StepFields";
import { Activity } from "@/components/Activity";
import { CopyButton } from "@/components/CopyButton";
import { isHttpUrl, isLocalPath, safeHref } from "@/lib/safeurl";
import type { TileActivity } from "@/components/canvas/ui";
import { approveStep, backToTodo, markDone, prepare, saveDraftBody, saveDraftRows, saveDraftSpan } from "@/app/actions";
import { SheetDraft } from "@/components/SheetDraft";
import { isExternalApp, optionLabel, optionsOf, shownSig, type Draft } from "@/lib/agent/approval";

export type CardMode = "proposed" | "parked" | "sending" | "sent" | "unsent";

// paczka 22: kto i kiedy zatwierdził szkic (karta wysłanego i wysyłanego kroku). Zapis odtworzony z biegu wysyłki zna tylko górną granicę;
// wysłany szkic do aplikacji zewnętrznej bez zapisu zgody mówi to wprost (warn)
export function approvalNote(s: Pick<Step, "approval" | "approvedAt">, external: boolean): { text: string; warn: boolean } | null {
  const a = s.approval;
  if (a?.source === "click" && a.at) return { text: `Zatwierdziłeś ${fmtDateTime(a.at)}`, warn: false };
  if (a?.source === "send-run" && a.before) return { text: `Zatwierdziłeś przed ${fmtDateTime(a.before)}`, warn: false };
  if (s.approvedAt) return { text: `Zatwierdziłeś ${fmtDateTime(s.approvedAt)}`, warn: false };
  return external ? { text: "Brak zapisu Twojej zgody na ten szkic", warn: true } : null;
}

// tryb karty z stanu kroku: szkic do decyzji, szkic odłożony (krok wrócił do gotowych), wysyłka w toku, wysłano
export function cardModeOf(s: Step): CardMode | null {
  const draft = s.blocks?.some((b) => b.type === "draft") ?? false;
  if (s.status === "draft") return "proposed";
  if (s.status === "handoff" && s.prevStatus === "draft") return "sending";
  // zrobiony krok ze szkicem: coś poleciało = „Wysłano” (odrzucona opcja proposed obok wysłanej nie robi z kroku „Nie wysłano”);
  // nic nie wysłane (zamknięty „Zamknij bez wysyłki” albo przez agenta) = nic nie poleciało
  if (s.status === "done" && draft) return s.blocks!.some((b) => b.type === "draft" && b.status === "sent") ? "sent" : "unsent";
  if (s.status === "todo" && draft) return "parked";
  return null;
}

const PROMPT_APPS = new Set(["claudeapp", "code", "claude"]);
const COMMENT_APPS = new Set(["figma", "github", "clickup"]);
const MAIL_APPS = new Set(["gmail", "mail", "email", "outlook"]);
// przycisk celu: ticket, wątek albo dokument, w którym coś się zmieni (tylko http(s))
const openBtn = (l: { label: string; url: string } | null) => l && isHttpUrl(l.url)
  ? <a className="btn ico" href={l.url} target="_blank" rel="noopener" title={`Tu trafi wynik kroku: ${l.url}`}>{l.label}<Icon k="ext" size={13} sw={1.6} /></a> : null;

// issue: czemu mostek nie wyśle tego szkicu (brak konektora na Macu, kilka kont, konektor innej firmy); karta ostrzega, przycisk zgody nie działa
// before: obecna treść rzeczy, którą szkic zmienia (stepcard.beforeOf); wtedy obecna i nowa wersja stoją obok siebie ze zmianami podświetlonymi
// redo (paczka 51): przy kroku czeka prośba Piotra z czatu, więc szkic jest nieaktualny i przycisk zgody nie działa, aż agent przygotuje nową wersję
// account (paczka 87, pkt 3): konta do wyboru w nagłówku szkicu przed decyzją, jedno zaznaczone (pick), pinned = wybrane w kroku albo nazwane w szkicu
export type AccountPick = { options: { id: string; label: string }[]; pick: string | null; pinned: boolean };
export function PublishCard({ t, s, mode, aiOn, ownerName, link, connections, company, activity, waitsOn = [], issue = null, account: accPick = null, before = null, redo = false }: {
  t: Task; s: Step; mode: CardMode; aiOn: boolean; ownerName: string; link: string | null; connections: StepConnection[]; company: string | null; activity?: TileActivity | null; waitsOn?: string[]; issue?: string | null; account?: AccountPick | null;
  before?: Extract<Block, { type: "free" }> | null; redo?: boolean;
}) {
  const { drafts, chosen, rejected, multi } = optionsOf(s);
  // szkic kroku: wybrana opcja, inaczej pierwsza (przy jednym szkicu zawsze on); z niego nagłówek, miejsce i podpowiedź pod przyciskiem, bo te są na krok
  const d = chosen ?? drafts[0] ?? null;
  // wybrana już poszła, a krok wrócił do zrobienia („Przywróć do zrobienia”): zgody nie będzie (repo.approveDraft odmawia), więc karta pokazuje ją jak po wysyłce
  // i w rzędzie akcji zostawia tylko zamknięcie kroku (nową wysyłkę zapisuje się jako osobny krok)
  const sentAlready = chosen?.status === "sent";
  const pick = multi && (mode === "proposed" || mode === "parked") && !sentAlready;   // wybór opcji: siatka kart zamiast jednego podglądu
  const changes = (s.blocks?.find((b) => b.type === "changes") ?? null) as Extract<Block, { type: "changes" }> | null;
  // podgląd zmian: adres http(s) jako przycisk, ścieżka na dysku tylko jako tekst do skopiowania; wynik też tylko http(s);
  // po zamknięciu kroku przycisk podglądu i ścieżkę na dysku ma blok zmian pod kartą (jeden przycisk i jedna ścieżka, nie dwa obok siebie)
  const previewUrl = isHttpUrl(changes?.preview) ? changes.preview.trim() : null;
  const previewPath = !previewUrl && isLocalPath(changes?.preview) ? changes.preview.trim() : null;
  const sentHref = safeHref(link);
  const app = d?.target.app ?? s.tool, name = toolLabel(app), where = d?.target.where ?? null;
  const conn = connections.find((c) => c.id === s.connectionId) ?? null;
  const account = conn ? `${conn.label}${conn.account ? ` · ${conn.account}` : ""}` : null;
  const stays = !s.needsApproval && mode !== "sent";   // szkic bez zgody nigdzie nie leci: zatwierdzenie kończy krok
  const me = ownerName;
  const act = d?.target.action ?? "send";
  const isPrompt = PROMPT_APPS.has(app), isCommit0 = act === "commit" || act === "push" || act === "publish";
  const stale = drafts.some((x) => !!x.stale);
  const old = redo && (mode === "proposed" || mode === "parked");   // szkic sprzed prośby Piotra: tylko do wglądu
  const body0 = d?.body ?? s.output;
  // dokąd idzie szkic (jedno źródło dla przycisku, linii pod nim i nagłówka po wysyłce); stary szkic bez bloku (sama treść) liczy się jak przy zgodzie
  const dest = destOf(s) ?? (body0?.trim() ? destOf({ ...s, blocks: [...(s.blocks ?? []), { type: "draft", target: { app: s.tool, action: "send" }, body: body0, status: "proposed" }] }) : null);
  const label = (x: Draft) => optionLabel(x, drafts.indexOf(x));
  const opt = multi && chosen ? ` · ${label(chosen)}` : "";   // nazwa wybranej opcji w nagłówku po decyzji
  // nagłówek: stan kroku i słowo „Szkic” stoją w nagłówku „Teraz” (paczka 30: jedna linia „Szkic do zatwierdzenia”), więc tu tylko dokąd:
  // po wysyłce i w toku aplikacja z miejscem; przed decyzją sama aplikacja (miejsce jest pod przyciskiem); odłożony z miejscem, bo przycisku zgody nie ma na wierzchu
  const head = mode === "sent" && dest?.kind === "file" ? <><b>Plik na Macu</b>{s.filePath ? ` · ${fileName(s.filePath)}` : where ? ` · ${where}` : ""}</>
    : mode === "sent" || mode === "sending" || mode === "unsent" || sentAlready ? <><b>{dest?.name ?? name}</b>{opt}{where ? ` · ${where}` : ""}</>
    : stays ? <b>Zostaje w zadaniu</b>
    : mode === "parked" ? <><b>{name}</b>{where ? ` · ${where}` : ""}</>
    : <b>{dest?.name ?? name}</b>;

  // podgląd i formularz zgody jednego szkicu (przy opcjach każdej z osobna); formularz „pub-<krok>” przy jednym szkicu, „pub-<krok>-<i>” przy opcjach;
  // dd: dokąd idzie ten szkic (przy opcjach miejsce tej opcji, nie kroku), stąd dymek przycisku
  const view = (di: Draft | null, i: number, dd: Dest | null = dest) => {
    const action = di?.target.action ?? "send", where = di?.target.where ?? null, body = di?.body ?? s.output;
    // komentarz: wprost (action comment) albo odpowiedź/wysyłka w aplikacji, gdzie treść ląduje jako komentarz; commit i push to zapis kodu, nie komentarz
    const isCommit = action === "commit" || action === "push" || action === "publish";
    const isRows = !!di?.rows?.length || !!(di?.sheet?.length && di.columns?.length), isComment = action === "comment" || (COMMENT_APPS.has(app) && (action === "reply" || action === "send"));
    // podgląd: jak to będzie wyglądać po drugiej stronie (wiadomość w wątku, e-mail z nadawcą i tematem, komentarz/ticket)
    const who = app === "gmail" ? `Od: ${conn?.account ?? "Twoje konto"} · Do: ${where ?? "adresat z treści"}`
      : isCommit ? `${where ?? changes?.repo ?? name}${changes?.branch && !where?.includes(changes.branch) ? ` · ${changes.branch}` : ""} · ${action === "publish" ? "push i publikacja prototypu" : action === "push" ? "push" : "commit"} · jako ${me}`
      : isComment ? `Komentarz w: ${where ?? name} · jako ${me}`
      : app === "clickup" ? `${where ?? "ClickUp"} · ${action === "update" ? "zmiana" : "nowe zadanie"} · jako ${me}`
      : app === "slack" || app === "whatsapp" ? `${me} · ${mode === "sent" || di?.status === "sent" ? "wysłano" : "teraz"}`
      : isPrompt ? `Prompt dla ${name}${where ? ` · ${where}` : ""}`
      : `${me}${where ? ` · ${where}` : ""}`;
    // pole z formatowaniem dla zwykłej treści przed decyzją; jego ukryte pole „body” należy do formularza „Zatwierdź”
    // szkic z obrazkiem zostaje tylko do odczytu (edytor by go zgubił) i pokazuje się sformatowany
    const editable = (mode === "proposed" || mode === "parked") && !sentAlready && !isRows && !((isPrompt || isCommit) && di) && !/!\[[^\]]*\]\(/.test(body ?? "");
    const sfx = multi ? "-" + i : "", formId = "pub-" + s.id + sfx;
    // podpis szkicu z tej karty: zgoda obejmie tylko tę wersję (miejsce, pola, wiersze, pliki), nawet gdy agent zmieni szkic przed kliknięciem;
    // drugi podpis, z treścią: gdy Piotr nic nie zmienił, pole nie wysyła treści i zgoda obejmuje dokładnie bajty agenta; przy opcjach numer opcji
    const seen = di ? shownSig(s, di, editable) : null, seenFull = di && editable ? shownSig(s, di, false) : null;
    const seenInput = seen ? <>{multi ? <input type="hidden" name="option" value={i} /> : null}<input type="hidden" name="seen" value={seen} />{seenFull ? <input type="hidden" name="seenFull" value={seenFull} /> : null}</> : null;
    // podgląd według rodzaju odpowiedzi: wiersze do arkusza jako tabela, prompt jako ramka kodu, reszta jako wiadomość „moja”
    // paczka 42: szkic z rodzajami kolumn (sheet) to arkusz do edycji w miejscu przed decyzją, po decyzji ten sam układ tylko do odczytu
    const approve = (text: string) => (
      <form id={formId} action={approveStep.bind(null, t.id, s.id)}>{seenInput}<PendingButton className="btn primary" busy={stays ? "Zapisuję…" : "Przekazuję agentowi…"} disabled={!!issue || old} title={old ? "Nieaktualny: " + REDO_STALE : issue ?? (stays ? "Szkic jest dobry, krok zrobiony" : `Claude ${isPrompt ? "uruchomi" : ACTION[action] ?? "wyśle"} dokładnie tę treść${dd?.kind === "send" ? " " + dd.in : ""}`)}>{text}</PendingButton></form>
    );
    const sheetOn = isRows && !!di?.sheet?.length && !!di.columns?.length;
    const sheetEdit = sheetOn && (mode === "proposed" || mode === "parked") && !sentAlready && di!.status !== "sent";
    // paczka 44: przy arkuszu (jeden szkic) przyciski zgody stoją w stopce arkusza, obok liczby wpisów i sumy, a nie pod kartą
    const nRows = di?.rows?.length ?? 0;
    const sheetActs = sheetEdit && !multi ? <>
      {approve(stays ? "Zatwierdź" : `Zatwierdź i wyślij ${nRows} ${nRows === 1 ? "wpis" : nRows % 10 >= 2 && nRows % 10 <= 4 && (nRows % 100 < 10 || nRows % 100 >= 20) ? "wpisy" : "wpisów"}`)}
      {aiOn ? <form action={prepare.bind(null, t.id, s.id)}><PendingButton className="btn" busy="Agent poprawia…">Przygotuj od nowa</PendingButton></form> : null}
      {mode === "proposed" ? <form action={backToTodo.bind(null, t.id, s.id)}><PendingButton className="btn" title="Szkic zostaje, krok wraca do zrobienia">Odłóż</PendingButton></form>
        : <form action={markDone.bind(null, t.id, s.id)}><PendingButton className="btn" title="Zamknij krok bez wysyłania">Zamknij bez wysyłki</PendingButton></form>}
    </> : null;
    const preview = sheetOn && di ? (
      <SheetDraft key={s.id + sfx} columns={di.columns!} sheet={di.sheet!} rows={di.rows ?? []} parts={di.parts ?? null} editable={sheetEdit} formId={sheetEdit ? formId : undefined}
        seenRows={sheetEdit ? shownSig(s, di, false, true) : null} onSave={sheetEdit ? saveDraftRows.bind(null, t.id, s.id, i) : undefined} actions={sheetActs}
        span={di.span ?? null} onSaveSpan={saveDraftSpan.bind(null, t.id, s.id, i)} />
    ) : isRows && di ? (
      <div className="thread"><div className="msg mine rows"><div className="who">{who}</div><Table columns={di.columns ?? di.rows![0].map((_, k) => `Kolumna ${k + 1}`)} rows={di.rows!} highlightFrom={0} md />{body ? <Markdown text={body} /> : null}</div></div>
    ) : (isPrompt || isCommit) && (di || mode !== "proposed") ? (
      <div className="thread"><div className="msg mine"><div className="who">{who}</div>{di?.subject ? <h4>{di.subject}</h4> : null}<pre className="code">{body || "Brak treści."}</pre></div></div>
    ) : editable ? (
      // przed decyzją: samo pole z formatowaniem, bez ramki wiadomości (dokąd poleci mówi nagłówek karty), żeby nie zagnieżdżać trzech tła w sobie
      // paczka 15, punkt 13: bez tytułu ticketu nad polem; paczka 30: bez osobnej etykiety „Szkic” (słowo stoi w nagłówku „Teraz”);
      // temat maila i tytuł nowego zadania zostają jako krótka linia, bo polecą razem z treścią
      <div className="pub-edit">
        {di?.subject && (MAIL_APPS.has(app) || action === "create") ? <p className="sub">{MAIL_APPS.has(app) ? "Temat" : "Tytuł"}: {di.subject}</p> : null}
        <RichField key={s.id + sfx} value={body ?? ""} form={formId} onSave={saveDraftBody.bind(null, t.id, s.id, i)} />
        {di?.fields?.length ? <Facts facts={di.fields} /> : null}
      </div>
    ) : (
      // po zatwierdzeniu: sformatowany podgląd, jak będzie wyglądać po drugiej stronie
      <div className="thread"><div className="msg mine">
        <div className="who">{who}</div>
        {di?.subject ? <h4>{di.subject}</h4> : null}
        {body ? <Markdown text={body} /> : <p>Brak treści.</p>}
        {di?.fields?.length ? <Facts facts={di.fields} /> : null}
      </div></div>
    );
    return { preview, approve, isRows, sheetActs: !!sheetActs, editable };
  };
  const one = view(d, 0);
  // paczka 49, punkt 3: „było / będzie” w dwóch kolumnach; przycisk „Otwórz w …” zostaje raz, w nagłówku karty
  const beforeUrl = before?.source?.url && isHttpUrl(before.source.url) ? before.source.url.trim() : null;
  const pair = before && beforeUrl && !multi && !one.isRows ? (
    <ComparePair>
      <CompareSide side="before" label="Obecna wersja" sel=".msg.doc"><SourceDoc b={before} href={beforeUrl} hide={[normUrl(beforeUrl)]} /></CompareSide>
      <CompareSide side="after" label={one.editable ? "Nowa wersja · możesz poprawić" : "Nowa wersja"} sel=".rf-doc, .msg.mine > :not(.who, h4, .facts)">{one.preview}</CompareSide>
    </ComparePair>
  ) : null;
  const mainLabel = approveLabel(dest, { stays, rows: one.isRows });
  const list = multi && !chosen && !pick;   // zamknięty albo w toku bez wybranej: opcje tylko do odczytu
  // przycisk celu w nagłówku karty przed wysyłką (po wysyłce link do wyniku; krok zamknięty bez wysyłki ma miejsce w rzędzie akcji strony); przy opcjach każda ma własny
  const tl = pick || list || mode === "sent" || mode === "unsent" ? null : targetLink(s, s.blocks, d ?? undefined);
  // karta jednej opcji: stan i nazwa, przycisk celu tej opcji, podgląd, linia z miejscem tej opcji, własny przycisk „Zatwierdź: Opcja X” (bez czasownika
  // aplikacji: miejsce mówi przycisk celu i linia pod podglądem); tylko do odczytu bez przycisków, linii miejsca i formularza
  const spread = new Set(drafts.map((x) => destHint(destOf({ ...s, blocks: [...(s.blocks ?? []).filter((b) => b.type !== "draft"), x] })))).size > 1;
  const optionCard = (di: Draft, i: number, ro: boolean) => {
    // miejsce tej opcji: z jej szkicu i klocków kontekstu kroku (blok zmian mówi, czy to commit albo prompt); każda opcja może iść gdzie indziej
    const od = destOf({ ...s, blocks: [...(s.blocks ?? []).filter((b) => b.type !== "draft"), di] });
    // paczka 15, punkt 14: linia miejsca tylko wtedy, gdy opcje idą w różne miejsca (inaczej nie odróżnia opcji, a Piotr uznał ją za zbędną)
    const v = view(di, i, od), oh = ro || stays || !spread ? null : destHint(od);
    return (
      <div key={i} className="block pub opt">
        <div className="pub-h">
          {/* paczka 30: stan („Wybierz opcję”, „Odłożony szkic”) mówi nagłówek „Teraz”, karta opcji niesie samą nazwę */}
          <span className="pub-t"><b>{optionLabel(di, i)}</b>{!ro && (di.stale || old) ? " · nieaktualna" : ""}</span>
          <span className="sp" />
          {ro ? null : openBtn(targetLink(s, s.blocks, di))}
        </div>
        {v.preview}
        {oh ? <p className="pub-dest">{oh}</p> : null}
        {ro ? null : <div className="actions">{v.approve(`Zatwierdź: ${optionLabel(di, i)}`)}</div>}
      </div>
    );
  };
  // odrzucone wersje po wyborze: zwinięte, do odczytu, bez przycisku otwarcia i bez formularza; nigdy obok siatki opcji (każda stałaby tam dwa razy)
  const rej = multi && chosen && !pick && rejected.length ? (
    <details className="fold rej">
      <summary><span className="k">Odrzucone wersje ({rejected.length})</span><Icon k="chev" size={10} sw={2.2} /></summary>
      <div className="stack">{rejected.map((r) => <div key={drafts.indexOf(r)} className="msg"><h4>{label(r)}</h4>{r.subject ? <div className="who">{r.subject}</div> : null}{r.body ? <Markdown text={r.body} /> : <p>Brak treści.</p>}</div>)}</div>
    </details>
  ) : null;

  return (
    <div className={"block pub " + mode + (one.sheetActs ? " sheetpub" : "") + (old ? " old" : "")}>
      {/* paczka 44: arkusz przed decyzją bez linii nagłówka (stan i dokąd mówi nagłówek dnia i przycisk w stopce) */}
      {one.sheetActs ? null : <div className="pub-h">
        <span className="tool-dot" style={{ ["--c" as string]: toolColor(app) }} />
        <span className="pub-t">{pick && !stays ? <b>{dest?.name ?? name}</b> : head}</span>
        <span className="sp" />
        {/* paczka 87, pkt 3: przed decyzją lista kont z jednym zaznaczonym (sugerowane albo wybrane); po wysyłce zostaje zapis, którym kontem */}
        {mode === "proposed" || mode === "parked" ? (accPick && !old ? <AccountPicker taskId={t.id} stepId={s.id} options={accPick.options} pick={accPick.pick} pinned={accPick.pinned} /> : null) : account ? <span className="pub-acc">{account}</span> : null}
        {openBtn(tl)}
        {mode === "sent" && sentHref ? <a className="btn ico" href={sentHref} target="_blank" rel="noopener" title={sentHref}>{openLabel(normalizeTool(app))}<Icon k="ext" size={13} sw={1.6} /></a> : null}
        {mode === "sent" && s.filePath ? <CopyButton text={s.filePath} label="Kopiuj ścieżkę" /> : null}
      </div>}
      {old ? <div className="note warn">Szkic sprzed Twojej prośby o zmiany. Zatwierdzisz nową wersję, gdy Claude ją przygotuje.</div> : null}
      {stale && !old ? <div className="note warn">Szkic sprzed zmiany zakresu: przed tym krokiem weszły nowe kroki, Claude przygotuje go od nowa, gdy je zrobi.</div> : null}
      {changes ? (
        <div className="actions">
          <a className="btn" href={"#zm-" + s.id} title="Pliki i diffy na kartce kroku">Zobacz zmiany ({changes.files.length})</a>
          {previewUrl && mode !== "sent" && mode !== "unsent" ? <a className="btn ico" href={previewUrl} target="_blank" rel="noopener" title={previewUrl}>Otwórz podgląd<Icon k="ext" size={13} sw={1.6} /></a> : null}
          {previewPath && mode !== "sent" && mode !== "unsent" ? <span className="sub" title="Podgląd leży na Macu: otwórz go w Finderze albo w przeglądarce">Podgląd: <code>{previewPath}</code> <CopyButton text={previewPath} label="Kopiuj ścieżkę" /></span> : null}
        </div>
      ) : null}
      {pick || list ? <div className="cmp">{drafts.map((di, i) => optionCard(di, i, list))}</div> : pair ?? one.preview}
      {rej}
      {mode === "sent" || mode === "sending" ? (() => { const n = approvalNote(s, s.needsApproval && isExternalApp(app)); return n ? <p className={n.warn ? "note warn" : "pub-dest"}>{n.text}</p> : null; })() : null}
      {sentAlready && (mode === "proposed" || mode === "parked") ? (
        // wybrana już poszła: „Przygotuj od nowa” zostawiłoby wysłaną w kroku bez niczego do zatwierdzenia, „Odłóż” nie ma czego odłożyć,
        // a linia miejsca obiecywałaby wysyłkę, której nie będzie; zostaje zamknięcie kroku i ta sama rada, którą dostaje agent w set_blocks
        <div className="actions">
          <form action={markDone.bind(null, t.id, s.id)}><PendingButton className="btn" title="Zamknij krok bez wysyłania">Zamknij bez wysyłki</PendingButton></form>
          <div className="note">Ten szkic już poszedł; nową wysyłkę zapisz jako osobny krok.</div>
        </div>
      ) : one.sheetActs ? (issue ? <div className="note warn">{issue}</div> : null) : mode === "proposed" ? (
        <div className="actions">
          {pick ? null : one.approve(mainLabel)}
          {aiOn ? <form action={prepare.bind(null, t.id, s.id)}><PendingButton className="btn" busy="Agent poprawia…">Przygotuj od nowa</PendingButton></form> : null}
          <form action={backToTodo.bind(null, t.id, s.id)}><PendingButton className="btn" title="Szkic zostaje, krok wraca do zrobienia">Odłóż</PendingButton></form>
          {issue ? <div className="note warn">{issue}</div> : null}
        </div>
      ) : mode === "parked" ? (
        <div className="actions">
          {pick ? null : one.approve(mainLabel)}
          {aiOn ? <form action={prepare.bind(null, t.id, s.id)}><PendingButton className="btn" busy="Agent poprawia…">Przygotuj od nowa</PendingButton></form> : null}
          <form action={markDone.bind(null, t.id, s.id)}><PendingButton className="btn" title="Zamknij krok bez wysyłania">Zamknij bez wysyłki</PendingButton></form>
          {issue ? <div className="note warn">{issue}</div> : null}
        </div>
      ) : mode === "sending" ? (
        <div className="actions">
          {waitsOn.length ? <span className="working" title="Zatwierdzone; wyśle się samo, gdy skończą się kroki przed nim">Zatwierdzone · wyśle po kroku {waitsOn.join(", ")}</span>
            : activity ? <Activity text={activity.text} detail={activity.detail} since={activity.since} who={activity.who ?? "Claude"} big />
            : <span className="working" title="Claude wysyła zatwierdzoną treść przez konektor; krok zamknie się sam"><span className="pulse" />Claude {isPrompt || isCommit0 ? "pracuje" : "wysyła"}{s.handoffAt ? ` od ${fmtTime(s.handoffAt)}` : ""}</span>}
          <form action={backToTodo.bind(null, t.id, s.id)}><PendingButton className="btn" title="Wstrzymaj wysyłkę; szkic zostaje" busy="Zatrzymuję…"><Icon k="stop" size={11} sw={2} /> Zatrzymaj</PendingButton></form>
        </div>
      ) : null}
    </div>
  );
}
