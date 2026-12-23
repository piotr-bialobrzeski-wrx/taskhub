// Wnętrze zadania: kanwa kroków z panelem. Panele (zadania i każdego kroku) są renderowane tu, na serwerze, i przekazywane do kanwy.
// Pola kroku edytuje się w miejscu, w którym je widać (StepFields); jedna główna akcja na stan kroku.
import { notFound } from "next/navigation";
import { requireOwner, appUrl } from "@/lib/session";
import * as repo from "@/lib/repo";
import { bundle } from "@/lib/services";
import { composeStatic } from "@/lib/agent/compose";
import { breakdownPrompt, handoffPrompt, claudeUrl } from "@/lib/agent/handoff";
import { AGENT_LABELS, agentKey, DECISION_TITLE_RE, EXTERNAL_TOOLS, isOwnerStep, needsOwnerCard, sphereOf, toolLabel, type Block, type Connection, type Question, type Step, type Task } from "@/lib/schema";
import { agentMinOf, estOf, fmtMin, remainEst, spentMin, taskAgent, taskSpent, todayISO } from "@/lib/time";
import { isComplete } from "@/lib/priority";
import { availableProviders } from "@/lib/ai";
import { externalLink } from "@/lib/links";
import { fileName, isHttpUrl, safeHref, thumbSrc } from "@/lib/safeurl";
import { bridgeHold, bridgeLabel, busyWith, noStepsWho, queueWho, shortTitle, type Worker } from "@/lib/auto";
import { accountChoice, BRIDGE_ALIVE_MS, CLOUD_STALE_MIN, connectorIssue, protocolOf } from "@/lib/bridge";
import { draftOf, draftsOf, optionsOf, wasSent } from "@/lib/agent/approval";
import { liveActivity, liveKey } from "@/lib/live";
import { openRuns, runFor, runForStep } from "@/lib/parallel";
import { LivePoll } from "@/components/LivePoll";
import { cpuLog, cpuStart } from "@/lib/cpu";
import { liveConfig, realtimeSocket } from "@/lib/live-signal";
import { Activity } from "@/components/Activity";
import type { TileActivity } from "@/components/canvas/ui";
import { fmtDate, fmtTime, stepAsked, stepTile, taskActivity, taskStateOf, taskWaits, estText as estTextOf } from "@/lib/canvas/vm";
import { Why } from "@/components/Prio";
import { BlocksView, OptionButtons, type CardLinks } from "@/components/BlockRenderer";
import { ProtoFrame } from "@/components/ProtoFrame";
import { embedMode, isOwnPreview } from "@/lib/embed";
import { agentFeed, stepWaits, workBubble } from "@/lib/feed";
import { agentQueue } from "@/lib/agent/work";
import { beforeOf, decisionText, depCardsFor, howtoFor, destOf, doneOrder, hasOrder, foldsFor, hasComparison, kindsOf, nowHeading, openQuestions, pageLinks, prototypeLink, linkPlan, MANUAL_HEAD, normUrl, folderLink, readingResult, reportLines, splitBlocks, splitDecision, splitMain, stepKind, isSimpleTask, targetLink, timeAskOf, whoDid, isProjectStep, projectPrompt, redoOf, type CardState, type Redo } from "@/lib/stepcard";
import { PendingButton } from "@/components/Pending";
import { CopyButton } from "@/components/CopyButton";
import { TaskCanvas } from "@/components/canvas/TaskCanvas";
import { GrowTextarea } from "@/components/GrowTextarea";
import { DoneAsk, HeadTitle, InlineText, PromptBox, StepMeta, TimeAsk, type StepConnection, type StepModelInfo } from "@/components/StepFields";
import { choiceOf, LEVEL_LABELS, modelConfig, modelLabel, runLabel, stepLevel } from "@/lib/agent/models";
import { indexFrom } from "@/lib/search";
import { agentBarOf, doerOf, wantedAgent } from "@/lib/agent/runner";
import { Icon, plural } from "@/components/canvas/ui";
import { DueControl, PrioPicker, ProjectPicker } from "@/components/canvas/widgets";
import { projColor } from "@/components/canvas/ui";
import { PublishCard, cardModeOf, type AccountPick } from "@/components/PublishCard";
import { MonthDays } from "@/components/MonthDays";
import { monthView } from "@/lib/sheet-month";
import { dayKey } from "@/lib/clock";
import { answerQuestionForm, fixAfterCheck, restoreBlocksForm, backToTodo, cancelCloudRun, compose, dismissQuestion, factPref, handoff, linkTasks, markDone, prepare, renameTask, reopen, runInCloud, saveReport, stopWorkForm, setTaskDue, setLevel, setProject, trashTask, updateTaskForm } from "../../actions";

export const dynamic = "force-dynamic";

export default async function TaskPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ step?: string }> }) {
  const t0 = cpuStart();   // paczka 60: licznik procesora w Logs (bez rysowania widoku, tylko dane)
  const { id } = await params;
  const { step: focus } = await searchParams;
  const o = await requireOwner();
  let b = await bundle(o.id, id);
  // paczka 71: krok wzięty przez chmurę, która się urwała, nie wisi z „Claude w chmurze pracuje”: wraca do zrobienia z linią w rozmowie
  const cloudOld = (x: { status: string; cloud?: { state: string; takenAt?: string; seenAt?: string } | null }) => x.status === "handoff" && x.cloud?.state === "working"
    && Date.now() - new Date(x.cloud.seenAt ?? x.cloud.takenAt ?? 0).getTime() > CLOUD_STALE_MIN * 60_000;
  if (b.scored.find((s) => s.task.id === id)?.task.steps.some(cloudOld) && (await repo.expireCloudSteps(o.id, CLOUD_STALE_MIN))) b = await bundle(o.id, id);
  const cur = b.scored.find((s) => s.task.id === id);
  if (!cur) notFound();
  const t = cur.task;
  // paczka 19: zrobiony krok bez zlecenia na kartce (wynik je zastąpił) bierze je z poprzedniej wersji kartki
  const prevIds = t.steps.filter((s) => s.status === "done" && s.hasPrevBlocks && !hasOrder(s.blocks)).map((s) => s.id);
  const [factsPerStep, attachments, chatLog, groups, questions, bridge, stamp, pending, prevBlocks] = await Promise.all([
    Promise.all(t.steps.map((s) => repo.listFacts({ stepId: s.id }))),
    repo.listAttachments({ taskId: t.id }),
    repo.listChat(o.id, t.id, 8),
    repo.listGroups(o.id, t.id),
    repo.listQuestions(o.id, { taskId: t.id, open: true }),
    repo.bridgeStatus(o.id, BRIDGE_ALIVE_MS),
    repo.changeStamp(o.id, id),
    repo.listPendingChat(o.id, t.id),
    repo.prevBlocksOf(prevIds),
  ]);
  const providers = availableProviders(), aiOn = providers.length > 0;
  // dobór modelu kroku agenta (Ustawienia → Agent): co da „auto”, wybór Piotra i czym zrobił go ostatni bieg
  const mcfg = modelConfig(o.settings);
  const modelOf = (s: Step): (StepModelInfo & { now: string }) | null => {
    if (!mcfg || isOwnerStep(s)) return null;
    const lvl = stepLevel(s, { weight: cur.project?.weight }), auto = choiceOf(mcfg, lvl), cur2 = choiceOf(mcfg, lvl, s.modelPick);
    return {
      auto: `${LEVEL_LABELS[lvl]}: ${runLabel(auto.model, auto.effort)}`, pick: s.modelPick ?? null,
      choices: mcfg.choices.map((m) => ({ key: m, label: modelLabel(m) })), last: s.lastRun?.model ? runLabel(s.lastRun.model, s.lastRun.effort) : null,
      now: runLabel(cur2.model, cur2.effort),
    };
  };
  const feed = agentFeed(chatLog, Date.now(), (id) => stepWaits(t.steps.find((s) => s.id === id)));
  const origin = appUrl();
  // kto pracuje teraz (mostek na komputerze z bieżącym biegiem albo automat o pełnej godzinie) i nad czym
  // paczka 75: kilka biegów naraz; w zadaniu liczy się bieg tego zadania (kroki świecą każdy od swojego biegu)
  const runsNow = openRuns(bridge);
  const w: Worker = { alive: bridge.alive, name: bridge.name, run: liveActivity(runFor(bridge, t.id)), hold: bridgeHold(bridge.meta, bridge.pause) };
  const busy = busyWith(w.run, b.tasks);
  const asked = stepAsked(pending);   // paczka 32: krok z wiadomością Piotra bez odpowiedzi czeka na agenta, nie na Piotra
  const tiles = t.steps.map((s) => stepTile(t, s, b.tasks, liveActivity(runForStep(runsNow, t.id, s.id)) ?? w.run, asked.get(s.id) ?? null));
  const stateOf = (s: Step) => tiles.find((x) => x.id === s.id)!.state;
  const waits = taskWaits(t, b.tasks);
  const bp = !t.steps.length && !t.doneAt ? breakdownPrompt(t, b.rules, { appUrl: origin, projectName: cur.project?.name, companyId: cur.project?.companyId ?? null }) : null;

  // ---------- dymek pracy nad polem czatu i pasek nad kanwą ----------
  // Dymek: mostek pracuje nad tym zadaniem (co robi teraz, które kroki, „Zatrzymaj”) albo wysłana wiadomość czeka (kto ją weźmie i kiedy).
  // Pasek: tylko to, czego dymek nie mówi (stan kroków widać po kolorach kafelków): czeka na inne zadanie, trwa wysyłka z tego zadania, zadanie bez kroków
  const who = bp ? noStepsWho(w, t.id, busy) : null;
  const queue = pending.length ? queueWho(w, t.id, pending.length, busy) : null;
  const aq = await agentQueue(o.id, [w.run, ...runsNow.map(liveActivity)], b.tasks);
  const bubble = workBubble({ task: t, w, pending, busy, queue: aq });
  const sending = w.run && w.run.kind === "send" && w.run.taskId === t.id ? w.run : null;
  // pasek ma zawsze jedną krótką linię; pełne zdanie i szczegóły (ścieżki, polecenia) są w podpowiedzi po najechaniu
  const runbar = waits.length ? <span className="rb-t" title={waits.map((x) => x.title).join(", ")}><b>Czeka na zadanie:</b> {waits.map((x) => x.title).join(", ")}</span>
    : sending ? <Activity text={sending.text} detail={sending.detail} since={sending.since} who={bridgeLabel(w)} big />
    : who && !bubble ? <span className="rb-t" title={who.text}><b>Bez kroków</b> · {aiOn ? "napisz w doku, co ma zrobić agent" : who.short}</span>
    : null;
  const runAction = who && who.kind !== "decomposing" && !aiOn ? { label: "Rozpisz teraz", anchor: "rozpisz" } : null;

  // ---------- pytanie Claude (paczka 68, wersja A „Rozmowa z boku”) ----------
  // Pytanie stoi w panelu rozmowy, na dole wątku nad polem; jedyne pole na ekranie odpowiada na nie (ask w TaskCanvas).
  // Na karcie zostają tylko treść, przyciski opcji i odrzucenie; po odpowiedzi pytanie i odpowiedź są w historii wątku swojego kroku.
  const q: Question | undefined = questions[0];
  const qIdx = q?.stepId ? t.steps.findIndex((s) => s.id === q.stepId) : -1;
  const ask = q ? { id: q.id, stepId: qIdx >= 0 ? q.stepId : null, label: qIdx >= 0 ? String(qIdx + 1).padStart(2, "0") : null, title: qIdx >= 0 ? t.steps[qIdx].title : t.title } : null;
  const questionsNode = q ? (
    <div className="askcard" aria-live="polite">
      <div className="ask-h">
        {ask?.label ? <span className="ask-n">{ask.label}</span> : null}
        <span className="ask-t">Pytanie od Claude{ask?.label ? ` · ${ask.title}` : ""}{questions.length > 1 ? ` · jeszcze ${questions.length - 1}` : ""}</span>
        <form action={dismissQuestion.bind(null, t.id, q.id)}><button className="icobtn" type="submit" aria-label="Odrzuć pytanie" title="Odrzuć pytanie"><Icon k="x" size={12} sw={2} /></button></form>
      </div>
      <div className="ask-b">{q.text}</div>
      {q.options.length ? (
        <form className="ask-o" action={answerQuestionForm}>
          <input type="hidden" name="taskId" value={t.id} /><input type="hidden" name="questionId" value={q.id} />
          <OptionButtons className="actions" options={q.options} recommended={q.recommended} why={q.why} />
        </form>
      ) : null}
      <div className="ask-f">{q.options.length ? "Wybierz albo odpowiedz w polu pod spodem" : "Odpowiedz w polu pod spodem"}</div>
    </div>
  ) : null;

  // ---------- panel zadania ----------
  // paczka 42: zadanie miesiąca z krokami-arkuszami (wpisy czasu) dostaje kalendarz dni z ich stanem
  const month = monthView(t, dayKey(new Date()));
  // panele kroków powstają niżej; kalendarz miesiąca pokazuje pod sobą kartę wybranego dnia (paczka 44), więc dostaje ten sam obiekt
  const panels: Record<string, React.ReactNode> = {}, dayCards: Record<string, React.ReactNode> = {};
  const taskBar = <><HeadTitle value={t.title} placeholder="Nazwa zadania" save={renameTask.bind(null, t.id)} /><PrioPicker base={cur.score.base} eff={cur.score.eff} why={cur.score.why.map((w) => `${w.v > 0 ? "+" : ""}${w.v} ${w.txt}`).join("; ")} cls="head" onPick={setLevel.bind(null, t.id)} /><span className="chip">{t.steps.filter((s) => s.status === "done").length}/{t.steps.length} kroków</span></>;
  const taskBody = (
    <>
      {t.summary ? <p>{t.summary}</p> : null}
      {month ? <MonthDays taskId={t.id} view={month} cards={dayCards} /> : null}
      <div className="time-row">
        <div><div className="lbl">Projekt</div><ProjectPicker projects={b.projects.map((p) => ({ id: p.id, name: p.name, color: p.color }))} value={t.projectId} cls="boxed" onPick={setProject.bind(null, t.id)} /></div>
        <div><div className="lbl">Termin</div><DueControl value={{ due: t.due, kind: t.dueKind ?? "by", repeat: t.repeat ?? null }} min={todayISO()} onChange={setTaskDue.bind(null, t.id)} /></div>
        <div><div className="lbl">Twój czas</div><div className="chip" style={{ height: 34, padding: "0 14px" }} title="Twoje kroki: ile zostało wg szacunków i ile już zmierzyłeś">{[remainEst(t) ? `Zostało ~${fmtMin(remainEst(t))}` : null, taskSpent(t) ? `⏱ ${fmtMin(taskSpent(t))}` : null].filter(Boolean).join(" · ") || "brak"}</div></div>
        {taskAgent(t) ? <div><div className="lbl">Czas Claude'a</div><div className="chip" style={{ height: 34, padding: "0 14px" }} title="Liczy się sam: od chwili, gdy Claude zaczął krok, do jego zamknięcia">{fmtMin(taskAgent(t))}</div></div> : null}
      </div>
      <Why score={cur.score} />
      {t.doneAt ? (
        <div><div className="lbl">Co zostało zrobione · {fmtDate(t.doneAt)}</div>
          {t.noteSummary || t.noteText ? <div className="review"><div>{t.noteSummary ?? t.noteText}</div></div> : <div className="note">Brak podsumowania. Claude dopisze je przez konektor albo wpisz je w notatce.</div>}
          {t.noteText && t.noteText !== t.noteSummary ? <details className="edit" style={{ marginTop: 6 }}><summary>Notatka dla agentów</summary><div className="an">{t.noteText}</div></details> : null}
        </div>
      ) : null}
      {t.source || (t.titleOriginal && t.titleOriginal !== t.title) ? (
        <div><div className="lbl">Jak wpadło</div>
          {t.source ? <div className="note">{t.source}</div> : null}
          {t.titleOriginal && t.titleOriginal !== t.title ? <div className="note sub" title="Claude przeredagował tytuł zadania; tak brzmiał na początku">Pierwotny tytuł: {t.titleOriginal}</div> : null}
        </div>
      ) : null}
      {attachments.length ? (
        <div><div className="lbl">Grafiki i pliki</div>
          <div className="gal">{attachments.map((a) => {
            // adres pliku tylko http(s) albo /api/files/<id>; SVG nie jako obrazek (serwer oddaje go do pobrania), tylko jako plik
            const href = safeHref(a.url), img = a.kind === "image" && !!href && !/svg/i.test(a.mime ?? "") && !/\.svg$/i.test(a.name ?? "");
            return (
            <div key={a.id} className="gal-item">
              {img ? <a href={href} target="_blank" rel="noopener"><img src={thumbSrc(href)} loading="lazy" alt={a.caption ?? a.name ?? ""} /></a> : <div className="ph">{a.kind === "link" ? "Link" : "Plik"}</div>}
              <div><b>{a.caption ?? a.name ?? "Załącznik"}</b>{href && !img ? <a className="chip" href={href} target="_blank" rel="noopener">{a.name ?? a.url}</a> : null}{a.analysis ? <details><summary>Analiza agenta</summary><div className="an">{a.analysis}</div></details> : null}</div>
            </div>
            );
          })}</div>
        </div>
      ) : null}
      {t.dependsOn.length ? (
        <div><div className="lbl">Zaczyna się po zadaniach</div>
          <div className="deps">{t.dependsOn.map((d) => { const x = b.tasks.find((y) => y.id === d); return x ? (
            <form key={d} action={linkTasks.bind(null, d, t.id, false)}><button className="chip" type="submit" title="Usuń tę zależność"><span className="d" style={{ ["--c" as string]: isComplete(x) ? "var(--ok)" : "var(--sub)" }} /><span>{x.title}</span><span className="x">×</span></button></form>
          ) : null; })}</div>
        </div>
      ) : null}
      {bp && !aiOn && who ? (
        <div><div className="lbl">Kroki</div>
          <p>{who.text} Gdy się spieszysz, zrób to ręcznie w Claude (poniżej gotowy prompt).</p>
          <details id="rozpisz" className="edit" style={{ marginTop: 8 }}><summary>Rozpisz ręcznie w Claude</summary><PromptBox text={bp} openUrl={claudeUrl(bp)} /></details>
        </div>
      ) : null}
      <details className="edit">
        <summary>Edytuj tytuł, cel i opis</summary>
        <form className="stack" action={updateTaskForm}>
          <input type="hidden" name="id" value={t.id} /><input type="hidden" name="level" value={t.level} /><input type="hidden" name="due" value={t.due ?? ""} /><input type="hidden" name="projectId" value={t.projectId ?? ""} />
          <label className="field"><span>Tytuł</span><input className="in" name="title" defaultValue={t.title} required /></label>
          <label className="field"><span>Cel</span><GrowTextarea name="summary" defaultValue={t.summary} /></label>
          <label className="field"><span>Jak wpadło</span><GrowTextarea name="source" defaultValue={t.source} /></label>
          <div className="actions"><PendingButton className="btn primary">Zapisz</PendingButton></div>
        </form>
      </details>
      <div className="actions"><form action={trashTask.bind(null, t.id)}><PendingButton className="btn danger" title={`Do kosza; znika po ${repo.TRASH_DAYS} dniach`}>Do kosza</PendingButton></form></div>
    </>
  );

  // ---------- panele kroków ----------
  // połączenia do wyboru w kroku: tylko z tej sfery co zadanie (zadanie prywatne nie dostaje Slacka firmy); nazwa firmy do etykiety
  const sphere = sphereOf(cur.project, b.companies);
  const connections = b.connections.filter((c) => c.sphere === sphere).map((c) => ({ id: c.id, label: c.label, app: c.app, account: c.account, company: c.companyId ? b.companies.find((x) => x.id === c.companyId)?.name ?? null : null, sphere: c.sphere, active: c.state === "active" }));
  const company = cur.project?.companyId ? b.companies.find((x) => x.id === cur.project!.companyId)?.name ?? null : null;
  const ctx = { color: cur.project ? projColor(cur.project.color) : "var(--sub)", text: [cur.project?.name ?? "bez projektu", company ?? (sphere === "private" ? "prywatne" : "zawodowe")].join(" · ") };
  // szkic do aplikacji, której mostek nie wyśle (brak konektora na Macu, kilka kont, konektor innej firmy): karta ostrzega i nie daje zatwierdzić
  const issueOf = (s: Step): string | null => {
    const m = cardModeOf(s), raw = draftOf(s)?.target.app;
    if (!raw || !s.needsApproval || (m !== "proposed" && m !== "parked") || destOf(s)?.kind !== "send") return null;
    return connectorIssue(b.connections, b.companies, { app: raw, connectionId: s.connectionId, companyId: cur.project?.companyId ?? null, where: draftOf(s)?.target.where ?? null });
  };
  // paczka 87, pkt 3: konto wysyłki w nagłówku szkicu: zawsze lista kont tej aplikacji z jednym sugerowanym (to samo liczenie co zgoda i wysyłka z Maca)
  const accountOf = (s: Step): AccountPick | null => {
    const m = cardModeOf(s), d = draftOf(s);
    if (!d || !s.needsApproval || (m !== "proposed" && m !== "parked") || destOf(s)?.kind !== "send") return null;
    const ch = accountChoice(b.connections, { app: d.target.app, connectionId: s.connectionId, host: null, companyId: cur.project?.companyId ?? null, where: d.target.where ?? null });
    const opts = ch.options.filter((c) => c.sphere === sphere || c.id === ch.pick?.id);
    if (!opts.length) return null;
    const firm = (c: Connection) => (c.companyId ? b.companies.find((x) => x.id === c.companyId)?.name ?? null : c.sphere === "private" ? "prywatne" : null);
    const label = (c: Connection) => [String(c.meta.server ?? c.label), c.account, firm(c)].filter(Boolean).join(" · ");
    return { options: opts.map((c) => ({ id: c.id, label: label(c) })), pick: ch.pick?.id ?? null, pinned: ch.pinned };
  };
  t.steps.forEach((s, i) => { panels[s.id] = <StepPanel t={t} s={s} state={stateOf(s)} facts={factsPerStep[i]} attachments={attachments} aiOn={aiOn} rules={b.rules} samples={b.samples} origin={origin} waits={waits.length > 0} companyId={cur.project?.companyId ?? null} company={company} connections={connections} ctx={ctx} ownerName={o.name?.split(" ")[0] || "Ty"} activity={tiles[i].activity} runId={w.run?.stoppable ? w.run.runId ?? null : null} oldMac={protocolOf(bridge.meta.v) < 2} macAlive={bridge.alive} issue={issueOf(s)} account={accountOf(s)} model={modelOf(s)} project={cur.project?.name ?? null} prev={prevBlocks.get(s.id) ?? null} redo={redoOf(pending, t.id, s.id, w.run)} />; });
  month?.cells.forEach((c) => { if (c.step) dayCards[c.step.id] = panels[c.step.id]; });

  const lc = await liveConfig(o.id);   // paczka 60: kanał sygnału w chwili zmiany
  const sig = lc ? { socket: realtimeSocket(lc.url, lc.key), topic: lc.topic } : null;
  cpuLog("page /tasks", t0);
  return (
    <>
    <LivePoll taskId={t.id} liveKey={liveKey(stamp, bridge.runs, bridge.alive)} active={!!w.run || !!bubble || pending.length > 0 || t.steps.some((s) => s.status === "handoff" || (!!s.cloud && s.cloud.state !== "auto")) || (!!bp && !t.doneAt)} live={sig} />
    <TaskCanvas
      project={cur.project ? { name: cur.project.name, color: projColor(cur.project.color) } : null}
      task={{ id: t.id, title: t.title, base: cur.score.base, eff: cur.score.eff, why: cur.score.why.map((w) => `${w.v > 0 ? "+" : ""}${w.v} ${w.txt}`).join("; "), state: taskStateOf(t, b.tasks), progress: { done: t.steps.filter((s) => s.status === "done").length, all: t.steps.length }, estText: estTextOf(t), activity: taskActivity(t.id, w.run), pending: pending.length }}
      queue={queue}
      agentQueue={aq}
      steps={tiles}
      groups={groups.map((g) => ({ id: g.id, name: g.name, color: g.color, x: g.x, y: g.y, w: g.w, h: g.h, members: g.members, auto: g.auto }))}
      aiOn={aiOn} agents={agentBarOf(o.settings, bridge)} index={indexFrom(b)}
      feed={feed} work={bubble}
      simple={isSimpleTask(t)} focus={focus ?? null} runbar={runbar} runAction={runAction} taskBar={taskBar} taskBody={taskBody} panels={panels} questions={questionsNode} ask={ask} />
    </>
  );
}

function StepPanel({ t, s, state, facts, attachments, aiOn, rules, samples, origin, waits, companyId, company, connections, ctx, ownerName, activity, runId, oldMac, macAlive, issue, account, model, project, prev, redo }: {
  t: Task; s: Step; state: string; facts: Awaited<ReturnType<typeof repo.listFacts>>; attachments: Awaited<ReturnType<typeof repo.listAttachments>>;
  aiOn: boolean; rules: Awaited<ReturnType<typeof repo.listRules>>; samples: Awaited<ReturnType<typeof repo.listSamples>>; origin: string; waits: boolean; companyId: string | null; company: string | null;
  connections: StepConnection[]; ctx: { color: string; text: string }; ownerName: string; activity: TileActivity | null; runId: string | null; oldMac: boolean; macAlive: boolean; issue: string | null; account: AccountPick | null;
  model: (StepModelInfo & { now: string }) | null; project: string | null; prev: Block[] | null; redo: Redo | null;
}) {
  // grafiki kroku (paczka 27): tylko przypisane przy rozpisaniu; krok sprzed przypisywania pokazuje tylko swoje (podgląd prototypu),
  // a wszystkie grafiki zadania są w opisie zadania
  const mine = repo.stepAttachments(s, attachments);
  // szczegóły są już w sekcji „Co”, więc blok tekstu z tą samą treścią odpada
  const blocks = (s.blocks?.length ? s.blocks : composeStatic(s.status === "done" ? { ...s, output: "" } : s, facts, mine ?? attachments.filter((a) => a.stepId === s.id))).filter((b) => !(b.type === "text" && !b.title && b.body.trim() === s.detail.trim()));
  // kalibracja tylko dla kroków Piotra (jego szacunki); czas Claude'a liczy się sam
  const own = isOwnerStep(s), agentMin = agentMinOf(s);
  const ext = EXTERNAL_TOOLS.has(s.tool) || s.tool === "file";   // plik na Macu robi tylko mostek: bez „Przygotuj”
  // jeden zestaw przycisków na rodzaj kroku: krok Claude'a (Przygotuj / Uruchom), decyzja Piotra (odpowiedź na kartce zamyka krok),
  // „Przeczytaj …” (Przeczytane), krok poza aplikacją (Zrobione z pytaniem o czas); szkic ma kartę publikacji
  const kind = stepKind(s);
  const open = kind === "decision" ? openQuestions(s) : [];
  const indexOf = (b: Block) => s.blocks?.indexOf(b) ?? -1;
  const link = externalLink(s.link, origin);
  const prompt = s.status === "handoff" ? handoffPrompt(t, s, rules, { appUrl: origin, companyId, attachments: (mine ?? attachments).filter((a) => a.analysis) }) : null;
  const review = s.review as { summary?: string; links?: string[]; fits?: boolean; warning?: string; pending?: boolean } | null;
  // karta publikacji zastępuje blok szkicu i rząd akcji: decyzja stoi przy miejscu docelowym i podglądzie
  const mode = cardModeOf(s);
  const done = s.status === "done";
  // sekcje (paczka 2, punkt 8; paczka 15): „Teraz” = stan i jedyny wyróżniony blok (akcje, czynność Claude, karta publikacji albo wynik),
  // pod nim główna treść, potem „Skąd” = materiały; wynik kroku (blok zmian w kodzie) idzie do „Teraz”, nie między materiały
  const { result, material: material0 } = splitBlocks(blocks);
  // paczka 49, punkt 3: obecna treść rzeczy, którą zmienia szkic, stoi w karcie publikacji obok nowej wersji, nie w „Skąd”
  const before = mode ? beforeOf(s) : null;
  // paczka 68, wariant A: instrukcja kroku Piotra stoi w „Teraz”, nad „Zrobione”, nie między materiałami
  const howtos = !mode ? howtoFor(t.steps, s) : [];
  // paczka 70: powód, dla którego ostatnia wysyłka wróciła („Zrób to ręcznie”), stoi nad szkicem, nie zwinięty w „Skąd te wpisy”
  const backNote = mode ? material0.find((b): b is Extract<Block, { type: "text" }> => b.type === "text" && b.title === MANUAL_HEAD) ?? null : null;
  const material = material0.filter((b) => b !== backNote && b !== before && !(open as Block[]).includes(b) && !(b.type === "howto" && howtos.some((h) => h.block === b)));   // otwarte pytania decyzji stoją w „Teraz”, nie między materiałami
  const form = s.blocks?.length ? { taskId: t.id, stepId: s.id } : undefined;
  const folds = foldsFor(state as CardState, mode, readingResult(s, material), kind === "decision");
  const cmp = hasComparison(material);   // kartka porównania (paczka 10, punkt 1): porównywane elementy u góry na całą szerokość, pod nimi karta publikacji
  // wybrana opcja już poszła, a krok wrócił do zrobienia: „Już wysłano” zamiast „Odłożony szkic” albo „Wybierz opcję” (karta nie daje zgody)
  // krok „Zleć w projekcie: …” robi wątek projektu Claude w chmurze: nagłówek mówi gdzie, a zamiast „Uruchom” jest polecenie do skopiowania
  // krok z kodem w projekcie Task Hub (paczka 14, punkt 1) też: mostek go nie zrobi, więc zamiast „Przygotuj” / „Uruchom” jest „Uruchom w chmurze”
  const inProject = (kind === "offline" || kind === "agent") && isProjectStep(s, project);
  const head0 = nowHeading(state as CardState, mode, t.steps.filter((x) => s.dependsOn.includes(x.id) && x.status !== "done").length || s.dependsOn.length, waits, mode === "sent" ? destOf(s) : undefined, draftsOf(s).length, optionsOf(s).chosen?.status === "sent", draftsOf(s).some((x) => !!x.stale));
  // paczka 51: prośba Piotra w czacie kroku przejmuje nagłówek „Teraz” (czeka na agenta albo agent ją wprowadza); kartka nie czeka na odświeżenie wyniku
  const redoOn = !!redo && !done && mode !== "sending";
  // „Uruchom w chmurze” (paczka 13, punkt 3): kliknięte czeka, aż mostek na Macu odpali chmurę (queued), potem aż chmura weźmie krok (rung)
  const cloud = s.status === "todo" && inProject ? s.cloud ?? null : null;
  const cloudTitle = cloud?.state === "rung" ? "Chmura rusza" : cloud ? "Czeka na chmurę" : "Do zrobienia w projekcie w chmurze";
  const head = redoOn ? { title: "", cls: redo!.state === "working" ? "handoff" : "blocked" } : inProject && state === "ready" && !mode ? { ...head0, title: cloudTitle } : head0;
  // paczka 22: zgoda przeszła z decyzji Piotra; linia zostaje też, gdy chmura już pracuje
  const fromIx = s.cloud?.from ? t.steps.findIndex((x) => x.id === s.cloud!.from) : -1;
  const fromStep = fromIx >= 0 ? t.steps[fromIx] : null;
  const consent = fromStep && !done ? `Zgoda z kroku ${String(fromIx + 1).padStart(2, "0")} „${shortTitle(fromStep.title, 50)}”${decisionText(fromStep) ? `: ${decisionText(fromStep).replace(/^Decyzj[ae]:\s*/i, "")}` : ""}.` : null;
  const cloudNote = !cloud ? null : cloud.state === "auto" ? (fromStep ? null : cloud.msg === "task" ? "Ruszy w chmurze sam, gdy skończą się kroki przed nim." : "Zleciłeś ten krok w rozmowie.")
    : cloud.state === "rung" ? `Mac odpalił Claude w chmurze${cloud.rungAt ? ` o ${fmtTime(cloud.rungAt)}` : ""}; zaraz weźmie ten krok i zamknie go z wynikiem.`
    : macAlive ? "Mac zaraz odpali Claude w chmurze; to trwa kilkanaście sekund." : "Aplikacja Task Hub na Macu teraz nie działa: chmura ruszy, gdy Mac wróci. Awaryjnie skopiuj polecenie i wklej je w projekcie Claude.";
  const draft = draftOf(s);   // wybrana opcja albo pierwszy szkic: linie raportu bez powtórki jej treści
  // raport bez powtórki streszczenia bloku zmian ani treści szkicu; „Do potwierdzenia: …” jako osobna linia
  const lines = reportLines(s.report, [...result.map((b) => b.summary), draft?.body, done && kind === "decision" ? decisionText(s) : null]);
  const outputExtra = done && s.output && s.output.trim() !== (s.report ?? "").trim() && !s.blocks?.length && mode !== "sent" ? s.output : null;
  // linki w rzędzie akcji: po wysyłce żadnych (karta ma link do wyniku); zrobiony krok z blokiem zmian pod kartą nie powtarza „Otwórz podgląd”,
  // bo ten przycisk niesie blok zmian (BlockRenderer); „Repozytorium” i inne linki zostają
  const found = pageLinks(s, result[0] ?? null, link ?? null, mode, done);
  const done0 = done && !found.length && mode !== "sent" ? targetLink(s, s.blocks) : null;   // zrobione bez linku do wyniku: zostaje chociaż miejsce, którego dotyczyło
  // miejsce docelowe (ticket, wątek, dokument) w nagłówku „Teraz” tylko bez karty publikacji: karta ma własny przycisk celu w nagłówku (przy opcjach
  // każda swój); po wysyłce jego miejsce zajmuje link do wyniku
  const target0 = !done && !mode ? targetLink(s, s.blocks) : null;
  const proto0 = prototypeLink(t.steps, s);   // paczka 19, punkt 1 i paczka 25: najnowszy podgląd prototypu, zawsze widoczny
  // paczka 31, krok 13: na kartce decyzji prototyp stoi w okienku pod pytaniem (z własnym „Otwórz prototyp”), więc przycisk w nagłówku znika.
  // Paczka 33: gdy decyzja ma otwarte pytanie, a strony nie da się osadzić, okienka nie ma, a „Otwórz prototyp” stoi w klocku z opcjami
  const em = proto0 ? embedMode(proto0, appUrl()) : "link";
  const qProto = !!proto0 && kind === "decision" && open.length > 0 && !done && !mode;
  const pframe = proto0 && kind === "decision" && !(qProto && em === "link") ? <ProtoFrame url={proto0} mode={em} own={isOwnPreview(proto0, appUrl())} quiet={qProto} /> : null;
  // paczka 33, „link stoi raz, w klocku, którego dotyczy”: okienko prototypu i karta publikacji mają pierwszeństwo, potem klocki z własnym
  // przyciskiem, potem nagłówek „Teraz” i rząd akcji, na końcu klocki link
  const plan = linkPlan(s.blocks, [kind === "decision" ? proto0 : null, ...(mode ? [null, ...draftsOf(s)].map((d) => targetLink(s, s.blocks, d ?? undefined)?.url) : [])]);
  const proto = kind !== "decision" && plan.keep(proto0) ? proto0 : null;
  const target = target0 && plan.keep(target0.url) ? target0 : null;
  const links = (done0 ? [done0] : found).filter((l) => plan.keep(l.url));
  const cl: CardLinks = { hide: plan.hide, hideLinks: plan.linkHide(), proto: qProto && proto0 ? { url: proto0, on: em === "link" } : null };
  // paczka 31, krótsza kartka decyzji: otwarta decyzja ma na wierzchu pytanie z opcjami (opis każdej przy jej przycisku) i prototyp pod pytaniem;
  // paczka 58: pod nimi materiał wyboru (tabele, listy, treści), a fakty i źródła zwijają się pod „Skąd to wiemy”
  const shortDecision = kind === "decision" && open.length > 0 && !done && !mode;
  const addFolder = !done ? folderLink(s) : null;   // paczka 22: krok oddany z braku folderu na Macu, przycisk otwiera aplikację Task Hub z pytaniem
  const topBrief = kind === "decision" && open.length > 0 && !done && !mode && !open[0].context?.trim() && !!s.detail.trim();
  const briefUp = topBrief || (kind === "decision" && open.some((q) => !!q.context?.trim()));
  // paczka 69: kroki, na które ten krok naprawdę jeszcze czeka (z numerem i nazwą); zrobione nie liczą się do „czeka na”
  const waitingOn = t.steps.filter((x) => s.dependsOn.includes(x.id) && x.status !== "done").map((x) => `krok ${String(t.steps.indexOf(x) + 1).padStart(2, "0")} „${shortTitle(x.title, 50)}”`);
  // paczka 69: w podpisie tylko kto robi (i model albo czas Claude'a przy kroku agenta); szacunek, czas Piotra i „czeka na N” zniknęły
  // paczka 84: kto robi krok (gdy Piotr poprosił o innego agenta) i kto go sprawdzi
  const doer = own ? null : AGENT_LABELS[doerOf(wantedAgent(s, t), s)];
  const checker = agentKey(s.checkBy) ? AGENT_LABELS[agentKey(s.checkBy)!] : null;
  const tech = [toolLabel(s.tool), model && !done ? model.now : null, own ? null : agentMin ? `${doer} ${fmtMin(agentMin)}` : null, checker ? `sprawdza ${checker}` : null, own ? null : s.needsApproval ? "wymaga zgody" : "bez zgody"].filter(Boolean).join(" · ");
  const took = whoDid(s) === "Ty" ? spentMin(s) : agentMin;
  const meta = done && s.filePath ? `Zapisano na Macu · ${fileName(s.filePath)}` : done ? `${whoDid(s)}${took ? ` · ${fmtMin(took)}` : ""}` : state === "ready" && !mode ? (own ? `Ty · ~${fmtMin(estOf(s))}` : `${toolLabel(s.tool)} · ${doer}${checker ? `, sprawdzi ${checker}` : ""}`) : null;

  // paczka 43: szkic-arkusz (np. wpisy czasu) stoi zawsze na całą szerokość, a źródła zwinięte pod nim („Skąd te wpisy”), jak w prototypie;
  // paczka 44: przed decyzją biała karta bez linii „Szkic do zatwierdzenia” (stan dnia mówi nagłówek dnia i przycisk zgody)
  const sheetCard = !!mode && (s.blocks ?? []).some((b) => b.type === "draft" && !!b.sheet?.length);
  const sheetOpen = sheetCard && (mode === "proposed" || mode === "parked");
  const now = (
    <div className={"zone ans now " + head.cls + (sheetCard ? " sheetc" : "")}>
      {redoOn ? <RedoHead redo={redo!} /> : null}
      {sheetOpen || redoOn ? null : <div className="now-h">
        {(s.status === "handoff" || (s.status === "todo" && activity)) && !mode ? (activity ? <Activity text={activity.text} detail={activity.detail} since={activity.since} who={activity.who ?? doer ?? "Claude"} big />
          : <span className="working" title={s.cloud ? "Claude w chmurze robi ten krok; wynik pojawi się tutaj" : prompt ? "Claude robi ten krok przez konektor; wynik pojawi się tutaj" : undefined}><span className="pulse" />{s.cloud ? "Claude w chmurze pracuje" : "Claude pracuje"}{s.handoffAt ? ` od ${fmtTime(s.handoffAt)}` : ""}</span>)
          : <span>{head.title}{done && s.doneAt ? ` ${fmtTime(s.doneAt)}` : ""}</span>}
        {meta && !(s.status === "todo" && activity) ? <small>· {meta}</small> : null}
        {activity && runId && !mode && !done ? <><span className="sp" /><form action={stopWorkForm.bind(null, t.id, runId)}><PendingButton className="btn ico" busy="Zatrzymuję…" title="Przerywa tę pracę Claude'a; wróci do niej później albo od razu, gdy napiszesz"><Icon k="stop" size={11} sw={2} /> Zatrzymaj</PendingButton></form></> : null}
        {proto && !shortDecision ? <><span className="sp" /><a className="btn ico" href={proto} target="_blank" rel="noopener" title={`Najnowszy podgląd prototypu: ${proto}`}>Otwórz prototyp<Icon k="ext" size={13} sw={1.6} /></a></> : null}
        {addFolder ? <><span className="sp" /><a className="btn ico" href={addFolder.href} title={`Otwiera aplikację Task Hub na Macu i pyta, czy dodać ${addFolder.path} (${addFolder.section})`}>Dodaj folder</a></> : null}
        {target && isHttpUrl(target.url) ? <>{(proto && !shortDecision) || addFolder ? null : <span className="sp" />}<a className="btn ico" href={target.url} target="_blank" rel="noopener" title={`Tu trafi wynik kroku: ${target.url}`}>{target.label}<Icon k="ext" size={13} sw={1.6} /></a></> : null}
        {done && s.filePath ? <><span className="sp" /><CopyButton text={s.filePath} label="Kopiuj ścieżkę" /></> : null}
      </div>}
      {s.tool === "file" && s.status === "todo" && oldMac ? <div className="note">Ten krok zapisze plik aplikacja Task Hub na Macu od wersji 0.1.7. Zaktualizuj ją w menu aplikacji.</div> : null}
      {backNote ? <div className="note"><b>Ostatnia wysyłka nie poszła.</b> {backNote.body}</div> : null}
      {mode ? <PublishCard t={t} s={s} mode={mode} aiOn={aiOn} ownerName={ownerName} link={link ?? null} connections={connections} company={company} activity={activity} issue={issue} account={account} redo={redoOn}
        waitsOn={t.steps.filter((x) => s.dependsOn.includes(x.id) && x.status !== "done").map((x) => `${String(t.steps.indexOf(x) + 1).padStart(2, "0")} „${x.title}”`)} before={before} /> : null}
      {consent && !mode ? <div className="note">{consent}</div> : null}
      {cloudNote && !mode ? <div className="note">{cloudNote}</div> : null}
      {addFolder ? <div className="note">Claude potrzebuje folderu {addFolder.path} w Ustawieniach aplikacji na Macu ({addFolder.section}). „Dodaj folder” otworzy aplikację i zapyta o zgodę; potem krok ruszy sam.</div> : null}
      {!mode && state === "blocked" ? <div className="note">{waits ? "Całe zadanie czeka, aż skończą się zadania, po których ma ruszyć." : `${cloud?.state === "auto" ? "Ruszy w chmurze sam" : "Ruszy"}, gdy skończ${waitingOn.length > 1 ? "ą" : "y"} się ${waitingOn.length ? waitingOn.join(", ") : "kroki, na które czeka"}.`}</div> : null}
      {/* paczka 69, wersja B: jedna kartka, jedna sprawa; kolejne pytanie stoi osobno, z podpisem, że to inna sprawa */}
      {/* paczka 69: kontekst decyzji stoi nad pytaniem; gdy agent go nie dał w pytaniu, jego miejsce zajmuje opis kroku (wtedy znika ze szczegółów) */}
      {topBrief ? <p className="q-ctx solo">{s.detail.trim()}</p> : null}
      {open.length && !done ? open.map((q, i) => <div key={"q" + i} className="stack">
        {i ? <div className="q-next"><b>{i === 1 ? "Drugie pytanie" : `Pytanie ${i + 1}`}</b> · osobno, bo to inna sprawa</div> : null}
        <BlocksView links={cl} blocks={[q]} form={form} indexOf={indexOf} />
      </div>) : null}
      {howtos.map((h, i) => <div key={"howto" + i} className="stack">
        <BlocksView blocks={[h.block]} />
        {h.from ? <span className="howto-from">Instrukcja z kroku <a href={`/tasks/${t.id}?step=${h.from.id}`} title={h.from.title}>{String(h.from.idx).padStart(2, "0")} {shortTitle(h.from.title.replace(/^Zleć w projekcie:\s*/i, ""), 40)}</a></span> : null}
      </div>)}
      {done && kind === "decision" && decisionText(s) ? <div className="note">{decisionText(s)}</div> : null}
      {/* paczka 79: krok decyzji bez pytania czeka na kartkę od Claude'a (osobna pozycja kolejki), zamiast zostawiać Piotra z samym „Zrobione” */}
      {needsOwnerCard(s) && DECISION_TITLE_RE.test(s.title.trim()) && s.dependsOn.every((d) => t.steps.find((x) => x.id === d)?.status === "done")
        ? <div className="note">Claude układa pytania z opcjami do tego kroku. Pojawią się tu za chwilę.</div> : null}
      {pframe}
      {done && result.length ? <BlocksView links={cl} blocks={result} form={form} indexOf={indexOf} /> : null}
      {done && lines.length ? <div className="stack">{lines.map((l, i) => l.confirm
        ? <div key={i} className="confirm"><b>Do potwierdzenia:</b><span>{l.text.replace(/^do potwierdzenia:\s*/i, "")}</span></div>
        : <div key={i} className="note">{l.text}</div>)}</div> : null}
      {outputExtra ? <div className="note">{outputExtra}</div> : null}
      {s.check ? <div className={"checkres" + (s.check.ok ? " ok" : "")}>
        <b>{AGENT_LABELS[agentKey(s.check.by) ?? "claude"]} sprawdził{s.check.ok ? ": bez uwag" : ": uwagi"}</b> <small>{fmtTime(s.check.at)}</small>
        <div className="checknotes">{s.check.notes}</div>
        {!s.check.ok && !wasSent(s) ? <form action={fixAfterCheck.bind(null, t.id, s.id)}><PendingButton className="btn" busy="Zlecam…" title={`${doer ?? "Agent"} poprawi krok według tych uwag`}>Niech {doer ?? "agent"} poprawi</PendingButton></form> : null}
      </div> : null}
      {review?.summary ? <div className={"review" + (review.fits === false || review.warning ? " warn" : "")}>{review.warning ? <div><b>Uwaga:</b> {review.warning}</div> : null}<div>{review.summary}</div>{review.links?.filter(isHttpUrl).length ? <div className="deps">{review.links.filter(isHttpUrl).map((u) => <a key={u} className="chip" href={u} target="_blank" rel="noopener"><span>{u.replace(/^https?:\/\//, "").slice(0, 40)}</span></a>)}</div> : null}</div> : null}
      {!mode || mode === "sent" || mode === "unsent" ? (
        <div className="actions">
          {s.status === "todo" && kind === "agent" && !inProject ? (<>
            {aiOn && !ext ? <form action={prepare.bind(null, t.id, s.id)}><PendingButton className="btn primary" busy="Agent przygotowuje…">Przygotuj</PendingButton></form> : null}
            {aiOn ? <form action={compose.bind(null, t.id, s.id)}><PendingButton className="btn" busy="Składam…" title="Agent składa panel z faktów, migawek i załączników">Pokaż kontekst</PendingButton></form> : null}
            {!aiOn && state === "ready" && !activity ? <form action={handoff.bind(null, t.id, s.id)}><PendingButton className="btn primary" title="Claude weźmie ten krok teraz; kafelek pokaże, że trwa praca" busy="Uruchamiam…"><Icon k="play" size={12} sw={2} /> Uruchom</PendingButton></form> : null}
          </>) : null}
          {s.status === "todo" && inProject && !cloud && state === "ready" ? <form action={runInCloud.bind(null, t.id, s.id)}><PendingButton className="btn primary" title="Claude w chmurze weźmie ten krok (odpala go aplikacja Task Hub na Macu) i zamknie go z wynikiem" busy="Zlecam…"><Icon k="play" size={12} sw={2} /> Uruchom w chmurze</PendingButton></form> : null}
          {cloud ? <form action={cancelCloudRun.bind(null, t.id, s.id)}><PendingButton className="btn" title={cloud.state === "auto" ? "Krok nie ruszy sam; uruchomisz go przyciskiem, gdy będzie gotowy" : "Chmura nie weźmie tego kroku; możesz zlecić go jeszcze raz"} busy="Wycofuję…"><Icon k="stop" size={11} sw={2} /> Wycofaj</PendingButton></form> : null}
          {s.status === "todo" && inProject ? <CopyButton className="btn" text={projectPrompt(t, s, origin)} label="Kopiuj polecenie" title="Awaryjnie: polecenie dla wątku w projekcie Claude w chmurze; wklej je tam, a wątek przeczyta zadanie i zamknie ten krok" /> : null}
          {s.status === "todo" && kind === "offline" && !cloud ? <DoneAsk taskId={t.id} stepId={s.id} title={s.title} primary={!inProject} /> : null}
          {s.status === "todo" && kind === "reading" ? <form action={markDone.bind(null, t.id, s.id)}><PendingButton className="btn primary" busy="Zapisuję…">Przeczytane</PendingButton></form> : null}
          {s.status === "todo" && kind === "decision" && !open.length ? <form action={markDone.bind(null, t.id, s.id)}><PendingButton className="btn primary" busy="Zapisuję…" title="Odpowiedzi już są; krok sprzed paczki 7 zamyka ten przycisk">Zrobione</PendingButton></form> : null}
          {s.status === "handoff" ? <form action={backToTodo.bind(null, t.id, s.id)}><PendingButton className="btn" title="Krok wraca do zrobienia; Claude odłoży ten krok" busy="Zatrzymuję…"><Icon k="stop" size={11} sw={2} /> Zatrzymaj</PendingButton></form> : null}
          {links.filter((l) => isHttpUrl(l.url)).map((l, i) => <a key={l.url} className={"btn ico" + (done && i === 0 ? " primary" : "")} href={l.url} target="_blank" rel="noopener" title={l.url}>{l.label}<Icon k="ext" size={13} sw={1.6} /></a>)}
          {done && kind === "decision" ? <form action={reopen.bind(null, t.id, s.id)}><PendingButton className="btn" busy="Otwieram…" title="Pytanie wraca na kartkę; nowa odpowiedź zamknie krok od nowa, a Claude poprawi to, co po niej przygotował"><Icon k="undo" size={13} sw={1.9} /> Zmień odpowiedź</PendingButton></form> : null}
          {done && kind !== "decision" && !wasSent(s) ? <form action={reopen.bind(null, t.id, s.id)}><PendingButton className="btn" title="Otwórz krok ponownie, żeby coś zmienić"><Icon k="undo" size={13} sw={1.9} /> Przywróć do zrobienia</PendingButton></form> : null}
        </div>
      ) : null}
      {s.status === "handoff" && prompt ? (
        <details className="edit">
          <summary>Awaryjnie: zrób to poza aplikacją</summary>
          <div className="stack">
            <PromptBox text={prompt} openUrl={claudeUrl(prompt)} />
            <form className="handoff-box" action={saveReport}>
              <input type="hidden" name="taskId" value={t.id} /><input type="hidden" name="stepId" value={s.id} />
              <div className="lbl">Wynik zrobiony poza aplikacją</div>
              <GrowTextarea className="out" minRows={3} name="report" placeholder="Wklej, co powstało: podsumowanie, link do artefaktu albo PR…" required />
              <div className="row"><input className="in" name="link" placeholder="Link do wyniku (opcjonalnie)" /><PendingButton className="btn primary" busy="Zapisuję…">Zapisz jako zrobione</PendingButton></div>
            </form>
          </div>
        </details>
      ) : null}
    </div>
  );
  const brief = <InlineText taskId={t.id} stepId={s.id} field="detail" value={s.detail} as="p" placeholder="Dodaj szczegóły: co dokładnie, gdzie, dla kogo…" />;
  // kartka zmieniona przez agenta po odpowiedzi Piotra: jedno kliknięcie przywraca poprzednią wersję (drugie wraca do zmienionej)
  const undo = s.hasPrevBlocks && !done ? (
    <form action={restoreBlocksForm} className="undo"><input type="hidden" name="taskId" value={t.id} /><input type="hidden" name="stepId" value={s.id} /><button type="submit" className="btn sm">Cofnij zmianę kartki</button></form>
  ) : null;
  // paczka 15 (punkty 7–9): bez sekcji „Co” (opis kroku idzie na dół, do zwiniętych informacji); główna treść zaraz pod „Teraz”,
  // „Skąd” (materiał z pochodzeniem) pod nią i zwinięte; karta z kartą publikacji i odczyt bez zmian (materiał jest tam treścią)
  // klocek link, którego wszystkie adresy stoją już gdzie indziej na kartce (paczka 33), nie liczy się do treści ani do podpisu sekcji
  const vis = (b: Block) => !(b.type === "link" && b.links.every((l) => cl.hideLinks?.includes(normUrl(l.url))));
  const split0 = mode || readingResult(s, material) ? { main: [] as Block[], sources: material } : splitMain(material);
  const split = { main: split0.main.filter(vis), sources: split0.sources.filter(vis) };
  // paczka 19 (wariant A): zrobiony krok ma pod wynikiem sekcję „Zlecenie” z klockami sprzed zamknięcia, każdy z ptaszkiem; pytanie pokazuje
  // wybraną odpowiedź. Bez zmian: karta publikacji (wysłany szkic jest zleceniem) i zrobiony odczyt Claude'a (materiał jest jego wynikiem)
  const order = done && !mode && !readingResult(s, material) ? doneOrder(s, split.main, prev) : [];
  const ask = timeAskOf(s);
  const tick = <span className="tick" aria-hidden="true"><Icon k="check" size={11} sw={2.6} /></span>;
  const orderZone = order.length ? (
    <div className="zone order">
      <div className="lbl">Zlecenie<span className="done-mark">{tick}Zrobione, {whoDid(s)}{s.doneAt ? `, ${fmtTime(s.doneAt)}` : ""}</span></div>
      {order.map((b, i) => <div key={i} className="order-b">{tick}<BlocksView links={cl} blocks={[b]} /></div>)}
    </div>
  ) : null;
  const main = order.length ? orderZone : split.main.length && folds.material ? <div className="zone src main">{undo ? <div className="lbl">{undo}</div> : null}<BlocksView links={cl} blocks={split.main} form={form} indexOf={indexOf} /></div>
    : split.main.length ? <details className="fold"><summary><span className="k">Wynik</span><span className="t">{kindsOf(split.main)}</span><Icon k="chev" size={10} sw={2.2} /></summary><BlocksView links={cl} blocks={split.main} form={form} indexOf={indexOf} /></details> : null;
  const kinds = kindsOf(split.sources);
  // obok w dwóch kolumnach tabela dostawała pół ekranu i ucinała ostatnie kolumny (paczka 43)
  const srcOpen = folds.material && !split.main.length && !sheetCard;   // „Skąd” rozwinięte tylko, gdy na karcie nie ma innej treści
  const skad = split.sources.length ? (srcOpen
    ? <div className="zone src"><div className="lbl">Skąd<span className="n">{kinds}</span>{split.main.length ? null : undo}</div><BlocksView links={cl} blocks={split.sources} form={form} indexOf={indexOf} /></div>
    : <details className="fold"><summary><span className="k">{sheetCard ? "Skąd te wpisy" : "Skąd"}</span><span className="t">{kinds}</span><Icon k="chev" size={10} sw={2.2} /></summary><BlocksView links={cl} blocks={split.sources} form={form} indexOf={indexOf} /></details>) : null;
  // paczka 17, punkt 1: materiał z kroków Claude'a, od których zależy ten krok Piotra, stoi na jego kartce (tylko do odczytu)
  const fromDeps = depCardsFor(t.steps, s).map((d) => (
    <div key={d.id} className="zone src"><div className="lbl">Z kroku {String(d.idx).padStart(2, "0")}<span className="n">{d.title}</span></div><BlocksView blocks={d.blocks} /></div>
  ));
  // krok bez żadnej treści od agenta: opis zostaje na wierzchu, inaczej karta byłaby pusta
  const bare = !material.length && !result.length && !mode && !order.length && !howtos.length;
  // krótsza kartka decyzji (paczka 31), paczka 58 wariant C: materiał wyboru (tabele, listy, treści, notatki) stoi rozwinięty zaraz pod pytaniem,
  // a w zwiniętym „Skąd to wiemy” zostaje tylko tło: fakty, wątki, maile, komentarze, pliki, linki i materiał z kroków przed decyzją
  const dec = splitDecision([...split.main, ...split.sources]);
  const why = shortDecision && (material.length || fromDeps.length) ? (
    <>
      {undo ? <div className="undo-row">{undo}</div> : null}
      {/* paczka 42: jedna lista klocków, żeby sąsiednie treści ze źródłem (np. obecna i nowa story) złożyły się w porównanie obok siebie */}
      {dec.choice.length ? <div className="zone src choice"><BlocksView links={cl} blocks={dec.choice} form={form} indexOf={indexOf} /></div> : null}
      {dec.background.length || fromDeps.length ? (
        <details className="fold why-fold"><summary><span className="k">Skąd to wiemy</span><span className="t">{[kindsOf(dec.background), ...depCardsFor(t.steps, s).map((d) => `krok ${String(d.idx).padStart(2, "0")}`)].filter(Boolean).join(", ")}</span><Icon k="chev" size={10} sw={2.2} /></summary>
          <div className="stack">
            {dec.background.length ? <BlocksView links={cl} blocks={dec.background} form={form} indexOf={indexOf} /> : null}
            {fromDeps}
          </div>
        </details>
      ) : null}
    </>
  ) : null;
  return (
    <>
      {/* paczka 49: porównanie „było / będzie” na górze w dwóch kolumnach, tabela zmian i fakty pod nim, każde na swojej szerokości */}
      {why ? <>{now}{why}</> : mode && skad && srcOpen ? (before ? <>{now}{skad}</> : cmp ? <>{skad}{now}</> : <div className="zones two">{now}{skad}</div>) : <>{now}{main}{skad}</>}
      {bare ? <div className="zone">{brief}</div> : null}
      {why ? null : fromDeps}
      {/* paczka 56: „Ile czasu to zajęło?” na dole kartki, pod treścią, nad szczegółami technicznymi */}
      {ask ? <TimeAsk key={s.id} taskId={t.id} stepId={s.id} est={own ? estOf(s) : 0} spent={spentMin(s)} saved={ask === "saved"} approval={!own && !!s.approval} /> : null}
      <details className="edit tech">
        <summary><span className="k">Szczegóły techniczne</span> · {tech}</summary>
        <div className="stack">
          {/* paczka 15, punkt 6: zadanie, projekt i firma tylko tutaj, na dole karty */}
          <div className="pctx"><span className="d" style={{ ["--c" as string]: ctx.color }} /><span>Zadanie <b>{t.title}</b> · {ctx.text}</span></div>
          {bare || briefUp ? null : <div className="zone"><div className="lbl">Opis kroku</div>{brief}</div>}
          {/* paczka 69 (zadanie „Czytelna kartka kroku decyzji”): tylko „Kto robi” i kroki, po których ten przyszedł (linki); bez szacunku, Twojego
              czasu, terminu (jest przy zadaniu), połączenia (wybiera agent) i pola linku (od tego jest rozmowa) */}
          <StepMeta taskId={t.id}
            step={{ id: s.id, tool: s.tool, own, agentMin, needsApproval: s.needsApproval, dependsOn: s.dependsOn }}
            steps={t.steps.filter((x) => x.id !== s.id).map((x) => ({ id: x.id, title: x.title, done: x.status === "done", idx: t.steps.indexOf(x) + 1 }))}
            model={done ? null : model} />
        </div>
      </details>
      {facts.length ? (
        <details className="edit">
          <summary>Fakty kroku ({facts.length}): przypnij lub ukryj, agent zapamięta</summary>
          <div className="stack">
            {facts.map((f) => (
              <div key={f.id} className="row" style={{ fontSize: 12.5 }}>
                <span style={{ flex: 1 }}><b>{f.label}</b>: {f.value}</span>
                <form action={factPref.bind(null, t.id, f.id!, { pinned: !f.pinned })}><PendingButton className="btn" title="Zawsze pokazuj">{f.pinned ? "📌 przypięte" : "Przypnij"}</PendingButton></form>
                <form action={factPref.bind(null, t.id, f.id!, { hidden: !f.hidden })}><PendingButton className="btn" title="Nie pokazuj">{f.hidden ? "ukryte" : "Ukryj"}</PendingButton></form>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </>
  );
}

// paczka 51: nagłówek kartki, gdy przy kroku czeka prośba Piotra z czatu: najpierw „czeka na Claude'a”, potem „Claude wprowadza Twoje zmiany”
// z bieżącą czynnością (gdy mostek ją zgłasza; bez zmyślonego postępu), pod spodem sama prośba
function RedoHead({ redo }: { redo: Redo }) {
  const more = redo.count > 1 ? ` (i ${redo.count - 1} wcześniejsz${redo.count - 1 === 1 ? "a" : "e"})` : "";
  return (
    <div className="redo">
      <div className="now-h">
        {redo.state === "working"
          ? <span className="working"><span className="pulse" />Claude wprowadza Twoje zmiany</span>
          : <span className="working wait"><span className="pulse" />Twoja prośba czeka na Claude'a</span>}
        {redo.state === "working" && redo.activity ? <Activity text={redo.activity.text} detail={redo.activity.detail} since={redo.activity.since} /> : <small>· od {fmtTime(redo.at)}</small>}
      </div>
      <p className="redo-q"><b>Twoja prośba{more}:</b> „{redo.text}”</p>
    </div>
  );
}
