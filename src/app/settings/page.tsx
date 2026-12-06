// Ustawienia: dwie sekcje (agent, połączenia). Każda ma to, co potrzebne na co dzień na wierzchu, a instrukcje i rzadkie czynności zwinięte.
// Pasek u góry jak na kanwie: wstecz z tytułem, szukajka, agent. Kotwice (#token itd.) otwierają zwinięte sekcje z wyników szukania.
import { AUTO_TEXT, BRIDGE_TEXT } from "@/lib/auto";
import { BRIDGE_ALIVE_MS, ago } from "@/lib/bridge";
import Link from "next/link";
import { requireOwner, appUrl } from "@/lib/session";
import * as repo from "@/lib/repo";
import { availableProviders } from "@/lib/ai";
import { searchIndex } from "@/lib/search";
import { agentBarOf, codexStateOf, gptModelOf, localModelOf, localStateOf, type AgentBar } from "@/lib/agent/runner";
import { AGENTS, AGENT_LABELS, type AgentKey } from "@/lib/schema";
import { fmtTime } from "@/lib/canvas/vm";
import { PendingButton } from "@/components/Pending";
import { TokenForm } from "@/components/TokenForm";
import { CopyButton } from "@/components/CopyButton";
import { ClientGuide, GptModelField, LocalModelField, ModelLevels, ProviderPicker } from "@/components/SettingsBits";
import { activeLimits, EFFORT_LABELS, EFFORTS, LEVEL_HINTS, LEVEL_LABELS, LEVELS, modelConfig, modelLabel, runLabel } from "@/lib/agent/models";
import { ConnectionsPanel, EngineConfig } from "@/components/ConnectionsPanel";
import { HashOpener, PageBar } from "@/components/PageBar";
import { Icon } from "@/components/canvas/ui";
import { createBridgeToken, createToken, revokeToken, saveGptModel, saveLocalModel, saveModelLevel, saveSettings } from "../actions";

export const dynamic = "force-dynamic";

const TOOLS = "list_tasks, get_task, get_rules, create_task, update_task, add_steps, update_step, set_blocks, complete_step, add_facts, add_snapshot, list_work, ask_question, get_attachment, describe_attachment, list_connections, list_companies, create_company, list_projects, create_project, list_rules, add_rule, update_rule";
const OUTCOME: Record<string, string> = { done: "zrobione", error: "błąd", limit: "limit Claude", auth: "wylogowany", stale: "wygasł", stopped: "zatrzymany przez Ciebie" };

function More({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <details className="more" id={id}>
      <summary><Icon k="chev" size={12} sw={2.2} />{title}</summary>
      <div className="more-b">{children}</div>
    </details>
  );
}

// jedno zdanie o stanie mostka: co robi teraz albo dlaczego stoi
function bridgeLine(b: repo.BridgeStatus): string {
  const st = b.meta.state as string | undefined, until = b.meta.until as string | undefined;
  if (!b.alive) return b.seenAt ? `nieaktywny, ostatni sygnał ${ago(b.seenAt)}` : "nie uruchomiony";
  if (b.runs.length > 1) return `pracuje naraz nad ${b.runs.length} rzeczami (od ${fmtTime(b.runs[0].startedAt)})`;
  if (b.run) return `pracuje${b.run.model ? ` na ${runLabel(b.run.modelUsed ?? b.run.model, b.run.effort)}` : ""}${b.run.note ? `: ${b.run.note}` : ""} (od ${fmtTime(b.run.startedAt)})`;
  if (st === "limit") return `czeka, limit Claude${until ? ` do ${fmtTime(until)}` : ""}`;
  if (st === "auth") return "Claude Code wylogowany: w Terminalu wpisz claude, potem /login";
  if (st === "error") return `ostatni bieg nie wyszedł, spróbuje znowu za chwilę`;
  if (st === "stopped") return `zatrzymany przez Ciebie na Macu${until ? `, wraca o ${fmtTime(until)}` : ""}`;
  return `czuwa, sprawdza pracę co kilkanaście sekund (sygnał ${ago(b.seenAt)})`;
}

// paczka 84: stan agentów w Ustawieniach → Agent: kto jest włączony i czy Mac może go uruchomić
const AGENT_LINE = (k: AgentKey, bar: AgentBar, codex: string, local: string): string => {
  if (!bar.on[k]) return "Wyłączony: nie bierze nowej pracy.";
  if (k === "claude") return "Robi wszystko, o co nie prosisz innego agenta.";
  if (k === "gpt") return codex === "ready" ? "Gotowy. Robi kroki, o które go poprosisz w zadaniu." : codex === "auth" ? "Codex na Macu jest wylogowany (w Terminalu: codex login), więc kroki dla GPT czekają." : "Na Macu nie ma Codex CLI albo aplikacja jest za stara, więc kroki dla GPT czekają.";
  return local === "ready" ? "Gotowy. Robi kroki, o które go poprosisz w zadaniu." : "Na Macu nie ma jeszcze Ollamy z modelem, więc kroki dla agenta lokalnego czekają (instrukcja niżej).";
};

export default async function Settings() {
  const o = await requireOwner();
  const [tokens, index, bridge, runs, connections, companies] = await Promise.all([repo.listApiTokens(o.id), searchIndex(o.id), repo.bridgeStatus(o.id, BRIDGE_ALIVE_MS), repo.listBridgeRuns(o.id, 6), repo.listConnections(o.id), repo.listCompanies(o.id)]);
  const avail = availableProviders();
  const pref = (o.settings as { aiProvider?: string }).aiProvider ?? "";
  const origin = appUrl();
  const mcp = origin + "/api/mcp";
  const when = (iso: string | null) => (iso ? iso.slice(0, 16).replace("T", " ") : "nigdy");
  // dobór modelu: poziomy z ustawień i limity, które jeszcze trwają („limit Fable do 01:00, poziomy z nim pracują na Opusie”)
  const mcfg = modelConfig(o.settings);
  const bar = agentBarOf(o.settings, bridge), codex = codexStateOf(bridge.meta), local = localStateOf(bridge.meta);
  const limits = Object.entries(activeLimits((o.settings as { modelLimits?: unknown }).modelLimits));
  const limitLine = mcfg && limits.length ? limits.map(([m, u]) => {
    const subs = [...new Set(LEVELS.filter((l) => mcfg.levels[l].model === m).map((l) => mcfg.levels[l].fallback).filter((f) => f && !limits.some(([x]) => x === f)))];
    return `limit ${modelLabel(m)} do ${fmtTime(u)}${subs.length ? `, pracuję na ${subs.map(modelLabel).join(" i ")}` : ""}`;
  }).join(" · ") : null;
  return (
    <main className="page withbar">
      <PageBar title="Ustawienia" index={index} screen="settings" agents={bar} aiOn={avail.length > 0} />
      <HashOpener />

      <section className="set" id="agent">
        <header className="set-h">
          <div><h2>Agent</h2><p>Kto wykonuje pracę agenta: rozkłada zadania na kroki, zbiera fakty, pisze szkice, zgłasza wyniki.</p></div>
          <span className="st active">{avail.length ? (pref === "openai" ? "GPT" : pref === "anthropic" ? "Claude" : "wbudowany") : bridge.alive ? "Claude · mostek" : "Claude · konektor"}</span>
        </header>
        <div className="set-b">
          {avail.length ? (
            <div className="kv"><span className="k">Model agenta wbudowanego</span><ProviderPicker value={pref} available={avail} action={saveSettings} /></div>
          ) : (
            <>
              <p className="sub" style={{ margin: 0 }}>Agent wbudowany jest wyłączony (brak klucza modelu). Pracuje Twój Claude z subskrypcji: mostek na komputerze, a gdy komputer śpi, zadanie zaplanowane co godzinę. Pytania zadaje w Task Hub. Zatwierdzone szkice wysyła tylko mostek.</p>
              <div className="kv"><span className="k">Mostek</span><span className={"st" + (bridge.alive ? " active" : "")}>{bridge.alive ? "działa" : "nieaktywny"}</span><span className="sub" style={{ flex: 1 }}>{bridgeLine(bridge)}{bridge.name ? ` · ${bridge.name}` : ""}</span></div>
              {limitLine ? <div className="kv"><span className="k">Limit modelu</span><span className="sub" style={{ flex: 1 }}>{limitLine}. Po tej godzinie biegi same wracają na model główny.</span></div> : null}
              <div className="kv"><span className="k">Zapas</span><span className="sub" style={{ flex: 1 }}>{AUTO_TEXT}</span></div>
              {AGENTS.map((k) => <div key={k} className="kv"><span className="k">{AGENT_LABELS[k]}</span><span className={"st" + (bar.on[k] && (k === "claude" || bar.ready[k]) ? " active" : "")}>{bar.on[k] ? "włączony" : "wyłączony"}</span><span className="sub" style={{ flex: 1 }}>{AGENT_LINE(k, bar, codex, local)}</span></div>)}
              <p className="sub" style={{ margin: 0 }}>Włączasz i wyłączasz agentów literami w prawym górnym rogu (C, G, L). Domyślnie wszystko robi Claude. Innego agenta prosisz w zadaniu albo w rozmowie, np. „zrób to przez GPT” albo „zrobi Claude, sprawdzi GPT”.</p>
            </>
          )}
          <div className="kv"><span className="k">Zasady pracy</span><span className="sub" style={{ flex: 1 }}>Jak agent ma działać: ogólne, projektu, narzędzia.</span><Link className="pill" href="/rules">Otwórz zasady</Link></div>
          {mcfg ? <More id="models" title="Dobór modelu i wysiłku do kroku">
            <div className="stack">
              <p className="sub" style={{ margin: 0 }}>Agent przy rozpisaniu nadaje każdemu krokowi poziom pracy, a mostek uruchamia Claude Code modelem i wysiłkiem tego poziomu. Krok oddany przez Claude&apos;a idzie przy następnej próbie poziom wyżej, projekt o ważności 5 też o jeden wyżej. Gdy model główny trafi na limit, biegi do końca limitu idą na zapasowym, potem same wracają. Na karcie kroku możesz zamiast „auto” wybrać konkretny model.</p>
              <ModelLevels action={saveModelLevel}
                rows={[...LEVELS].reverse().map((l) => ({ level: l, label: LEVEL_LABELS[l], hint: LEVEL_HINTS[l], ...mcfg.levels[l] }))}
                choices={mcfg.choices.map((m) => ({ key: m, label: modelLabel(m) }))} labels={Object.fromEntries(mcfg.choices.map((m) => [m, modelLabel(m)]))}
                efforts={EFFORTS.map((e) => ({ key: e, label: EFFORT_LABELS[e] }))} />
            </div>
          </More> : null}
          <More id="codex" title="GPT (Codex na Macu)">
            <div className="stack">
              <p className="sub" style={{ margin: 0 }}>Gdy poprosisz w zadaniu o GPT, mostek uruchamia Codex na Twoim koncie ChatGPT zamiast Claude Code. Codex dostaje tylko konektor Task Hub i wyszukiwarkę, więc kroki z aplikacjami z konta Claude (Slack, poczta, ClickUp), z kodem i z plikami na Macu robi dalej Claude. Wysiłek bierze się z poziomu kroku.</p>
              <ol className="steps">
                <li>Na Macu zainstaluj Codex CLI (w Terminalu: <code>brew install codex</code> albo <code>npm install -g @openai/codex</code>).</li>
                <li>Zaloguj się kontem ChatGPT: <code>codex login</code> i wybierz „Sign in with ChatGPT” (bez klucza API). Logowanie zostaje, więc włączanie i wyłączanie agentów go nie rusza.</li>
                <li>W aplikacji Task Hub na Macu: Ustawienia → Codex pokazuje stan; „Sprawdź teraz” odświeża go od razu.</li>
              </ol>
              <div className="kv"><span className="k">Model GPT</span><GptModelField value={gptModelOf(o.settings)} action={saveGptModel} /></div>
            </div>
          </More>
          <More id="local" title="Agent lokalny (model na Macu bez internetu)">
            <div className="stack">
              <p className="sub" style={{ margin: 0 }}>Agent lokalny to darmowy model, który działa na Twoim Macu przez Ollamę. Mostek uruchamia go przez Codex, tylko z konektorem Task Hub. Jest wolniejszy i słabszy niż Claude, więc nadaje się do prostych kroków, o które go poprosisz.</p>
              <ol className="steps">
                <li>Pobierz Ollamę ze strony <a href="https://ollama.com/download" target="_blank" rel="noreferrer">ollama.com/download</a>, otwórz plik i przeciągnij aplikację do Aplikacji. Uruchom ją raz.</li>
                <li>W Terminalu pobierz model: <code>ollama pull {localModelOf(o.settings)}</code> (kilkanaście GB, raz).</li>
                <li>Potrzebny jest też Codex CLI z sekcji wyżej (logowanie kontem ChatGPT nie jest potrzebne do modelu lokalnego).</li>
                <li>Włącz literę L w prawym górnym rogu. Aplikacja na Macu sama sprawdzi, czy Ollama działa.</li>
              </ol>
              <div className="kv"><span className="k">Model lokalny</span><LocalModelField value={localModelOf(o.settings)} action={saveLocalModel} /></div>
            </div>
          </More>
          <More id="bridge" title="Jak uruchomić mostek na komputerze (praca od razu, jak w Project Hub)">
            <div className="stack">
              <p className="sub" style={{ margin: 0 }}>{BRIDGE_TEXT} Mostek siedzi w aplikacji Task Hub na Maca: co kilkanaście sekund pyta Task Hub o pracę za darmo i tylko wtedy uruchamia w tle Claude Code na Twojej subskrypcji, z konektorami, które masz w Claude Code na tym komputerze. Działa, gdy komputer nie śpi; w pozostałym czasie pracuje zapas co godzinę.</p>
              <ol className="steps">
                <li><a className="pill" href="/api/app/download">Pobierz aplikację Task Hub na Maca</a> (plik .pkg) i zainstaluj ją dwuklikiem. Przy pierwszym otwarciu macOS może zapytać o zgodę dla aplikacji spoza App Store: Ustawienia systemowe → Prywatność i ochrona → „Otwórz mimo to”.</li>
                <li>Na tym Macu zainstaluj Claude Code i zaloguj się subskrypcją: w Terminalu <code>claude</code>, potem <code>/login</code> (jednorazowo; aplikacja sama go znajdzie). Starszą wersję zaktualizuj: <code>claude update</code>.</li>
                <li>Utwórz token mostka (jako nazwę wpisz nazwę komputera) i kliknij „Połącz aplikację”:
                  <div style={{ marginTop: 8 }}><TokenForm action={createBridgeToken} placeholder="Nazwa komputera, np. MacBook domowy" button="Token mostka" install={{ url: origin }} /></div>
                </li>
                <li>Gdy agent ma robić kroki z kodem: w aplikacji na Macu otwórz Ustawienia → Foldery z kodem i dodaj repozytoria (główny folder repozytorium, ten z katalogiem .git). Tylko w nich Claude zmienia pliki i uruchamia testy.</li>
              </ol>
              <p className="sub" style={{ margin: 0 }}>Aplikacja pokazuje stan mostka w pasku menu, ma szybki pasek do wysyłania zadań z każdego miejsca (domyślnie ⌥Spacja) i startuje po zalogowaniu do komputera. Claude Code nie pyta o zgodę na narzędzia, bo nikt nie siedzi przy klawiaturze, ale dostaje tylko listę dozwolonych: Task Hub, czytanie w Twoich konektorach i w sieci, a pliki i testy wyłącznie w folderach z kodem. W zwykłym biegu niczego nie wysyła: wiadomość, komentarz czy zmiana w innej aplikacji to szkic, który czeka na Twoje „Zatwierdź”. Zatwierdzony szkic wysyła osobny, krótki bieg tylko konektorem tej jednej aplikacji, a commit i push robi sama aplikacja na Macu, bez modelu. Bieg zatrzymasz z powiadomienia albo z menu aplikacji (Zatrzymaj bieg).</p>
            </div>
          </More>
          <More id="runs" title="Ostatnie biegi mostka">
            {runs.length ? (
              <table className="t">
                <thead><tr><th>Kiedy</th><th>Komputer</th><th>Wynik</th><th>Notatka</th></tr></thead>
                <tbody>{runs.map((r) => (
                  <tr key={r.id}><td>{when(r.startedAt)}</td><td>{r.bridge}</td><td>{r.kind === "send" ? "wysyłka: " : ""}{r.endedAt ? OUTCOME[r.outcome ?? ""] ?? r.outcome : "w toku"}</td><td className="sub" style={{ maxWidth: 420, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.note ?? ""}</td></tr>
                ))}</tbody>
              </table>
            ) : <p className="sub" style={{ margin: 0 }}>Jeszcze żadnego. Po uruchomieniu mostka tu będzie widać, co i kiedy zrobił.</p>}
          </More>
          <More id="agent-key" title="Jak włączyć agenta wbudowanego (płatny klucz API)">
            <p className="sub" style={{ margin: 0 }}>Dodaj zmienną <code>ANTHROPIC_API_KEY</code> albo <code>OPENAI_API_KEY</code> w ustawieniach hostingu (Vercel → Settings → Environment Variables) i wdróż ponownie. Bez klucza aplikacja działa bez opłat za tokeny.</p>
          </More>
        </div>
      </section>

      <section className="set" id="connections">
        <header className="set-h">
          <div><h2>Połączenia</h2><p>Kto jest podłączony do Task Hub (Claude, Claude Code, ChatGPT przez konektor MCP) i do czego agent ma dostęp: rejestr aplikacji, kont i firm.</p></div>
          <span className={"st" + (tokens.length ? " active" : "")}>{tokens.length ? `${tokens.length} ${tokens.length === 1 ? "klient" : tokens.length < 5 ? "klienci" : "klientów"}` : "nic nie podłączono"}</span>
        </header>
        <div className="set-b">
          <div className="kv"><span className="k">Adres konektora</span><code className="v">{mcp}</code><CopyButton text={mcp} /></div>
          <h3 className="set-sub">Klienci Task Hub</h3>
          {tokens.length ? (
            <table className="t">
              <thead><tr><th>Klient</th><th>Podłączony</th><th>Ostatnio użyty</th><th /></tr></thead>
              <tbody>{tokens.map((t) => (
                <tr key={t.id}><td>{t.name}{t.kind === "bridge" ? <span className="sub"> · mostek</span> : null}</td><td>{t.createdAt.slice(0, 10)}</td><td>{when(t.lastUsedAt)}</td>
                  <td style={{ textAlign: "right" }}><form action={revokeToken.bind(null, t.id)}><PendingButton className="pill danger" busy="Unieważniam…">Unieważnij</PendingButton></form></td></tr>
              ))}</tbody>
            </table>
          ) : <p className="sub" style={{ margin: 0 }}>Jeszcze nic nie jest podłączone. Rozwiń instrukcję poniżej.</p>}
          <More id="connect" title="Jak podłączyć klienta">
            <ClientGuide mcp={mcp} />
          </More>
          <More id="token" title="Token dla klienta bez logowania (np. skrypt, Claude Code na serwerze)">
            <TokenForm action={createToken} />
          </More>
          <More id="tools" title="Co potrafi konektor">
            <p className="sub" style={{ margin: 0 }}>Narzędzia: {TOOLS}. Podłączony klient czyta i zmienia Twoje zadania, kroki, fakty, załączniki i zasady; nigdy nie usuwa zadań.</p>
          </More>
          <ConnectionsPanel connections={connections} companies={companies} />
          <More id="engine" title="Konfiguracja dla nowego silnika (Claude Code na innym komputerze albo koncie)">
            <EngineConfig connections={connections} mcp={mcp} />
          </More>
        </div>
      </section>
    </main>
  );
}
