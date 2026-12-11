// Typy domenowe i schematy bloków. Jedno źródło prawdy dla UI, agenta, API i MCP.
import { z } from "zod";
import { DUE_KINDS, Repeat } from "./due";

// ---------- pochodzenie: skąd jest fakt, wiadomość, akcja ----------
export const Provenance = z.object({
  app: z.string().min(1),                 // 'clickup', 'slack', 'gmail', 'calendar', 'claude', 'manual', ...
  ref: z.string().optional(),             // nazwa pola / id wiadomości / identyfikator
  url: z.string().url().optional(),
  fetchedAt: z.string().optional(),       // ISO
});
export type Provenance = z.infer<typeof Provenance>;

// ---------- fakt: jedna istotna informacja ----------
export const Fact = z.object({
  id: z.string().optional(),
  label: z.string().min(1),
  value: z.string(),
  source: Provenance.optional(),
  pinned: z.boolean().optional(),
  hidden: z.boolean().optional(),
});
export type Fact = z.infer<typeof Fact>;

// ---------- bloki: uniwersalne klocki UI, z których agent składa panel ----------
export const TextBlock = z.object({
  type: z.literal("text"),
  title: z.string().optional(),
  body: z.string(),
});
export const FactsBlock = z.object({
  type: z.literal("facts"),
  title: z.string().optional(),
  facts: z.array(Fact).max(12),
});
export const ThreadMessage = z.object({
  author: z.string(),
  at: z.string().optional(),
  text: z.string(),
  mine: z.boolean().optional(),           // wiadomość Piotra
  source: Provenance.optional(),
});
export const ThreadBlock = z.object({
  type: z.literal("thread"),
  title: z.string().optional(),
  source: Provenance.optional(),
  messages: z.array(ThreadMessage).max(30),
});
export const DraftTarget = z.object({
  app: z.string(),                         // gdzie poleci
  where: z.string().optional(),            // '#dev', 'anna@firma.pl', 'lista Backlog'
  url: z.string().max(2000).optional(),    // adres miejsca docelowego (ticket, wątek, kanał, dokument): przycisk „Otwórz w …” jeszcze przed wysyłką
  action: z.enum(["send", "reply", "create", "update", "comment", "commit", "push", "publish", "other"]).default("send"),   // commit/push: zmiany w kodzie do opublikowania; publish (paczka 53): commit, push i skrypt publikacji prototypu
});
// paczka 42: wiersze szkicu jako arkusz do edycji w miejscu (wpisy czasu i każda inna lista wierszy do wysłania). Kolumna mówi, jak edytować
// komórkę: text (pole), choice (lista z wyszukiwarką; recent = „Ostatnio używane”), multi (kilka z listy, w komórce po przecinku), date (YYYY-MM-DD,
// kalendarz z „Dziś” i „Wczoraj”), time (HH:MM), duration (h:mm, suma pod tabelą), toggle (tak/nie). Słowniki (options) przynosi agent z aplikacji
// docelowej (np. projekty, kategorie i tagi z Pirxey Time), nigdy z kodu; hidden = kolumna domyślnie schowana pod „Kolumny”
export const SHEET_KINDS = ["text", "choice", "multi", "date", "time", "duration", "toggle"] as const;
export const SheetOption = z.object({
  value: z.string().min(1).max(200),
  color: z.string().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
  recent: z.boolean().optional(),
});
export const SheetColumn = z.object({
  kind: z.enum(SHEET_KINDS).default("text"),
  options: z.array(SheetOption).max(500).optional(),
  required: z.boolean().optional(),
  hidden: z.boolean().optional(),
  // choice/multi (paczka 87): true = lista zawsze z wyszukiwarką i „Ostatnio używane” (np. projekt), false = zwykła lista bez wyszukiwarki
  // i bez ulubionych (np. kategoria, tag); brak = wyszukiwarka od 9 opcji
  search: z.boolean().optional(),
  on: z.string().max(40).optional(),       // toggle: napis dla „tak” (np. „Rozliczalne”); „nie” zawsze „Nie”
});
// z czego zebrano wiersz (np. kilka aktywności przy jednym tickecie zsumowane w jeden wpis): znaczek Σ przy czasie pokazuje listę
export const SheetPart = z.object({ what: z.string().max(300), app: z.string().max(60).optional(), min: z.number().int().min(0).max(1440).optional() });
// ramy czasu przy arkuszu (np. start i koniec pracy dnia przy wpisach czasu): zostają w Task Hub, nie idą do aplikacji docelowej i nie wchodzą
// do podpisu zgody; kartka ostrzega, gdy suma czasów wierszy różni się od długości ram albo godzina wiersza wychodzi poza nie
const CLOCK = /^([01]?\d|2[0-3]):[0-5]\d$/;
export const DraftSpan = z.object({
  from: z.string().regex(CLOCK).optional(),
  to: z.string().regex(CLOCK).optional(),
});
export const DraftBlock = z.object({
  type: z.literal("draft"),
  title: z.string().optional(),
  target: DraftTarget,
  subject: z.string().optional(),
  body: z.string(),
  fields: z.array(Fact).max(12).optional(), // pola, które agent ustawi przy wysyłce (priorytet, lista, sprint)
  columns: z.array(z.string()).max(12).optional(), // wiersze do dopisania (arkusz, tabela): nagłówki i wiersze zamiast body
  rows: z.array(z.array(z.string().max(2000))).max(100).optional(),
  sheet: z.array(SheetColumn).max(12).optional(),   // rodzaje kolumn (ta sama kolejność co columns): wiersze stają się arkuszem do edycji w miejscu
  parts: z.array(z.array(SheetPart).max(20).nullable()).max(100).optional(),   // przy wierszu (ta sama kolejność co rows): z czego go zebrano
  span: DraftSpan.optional(),               // start i koniec (HH:MM), w których mieści się praca z wierszy; edytuje Piotr na kartce
  status: z.enum(["proposed", "approved", "sent"]).default("proposed"),
  stale: z.boolean().optional(),           // zakres pracy zmienił się po napisaniu szkicu (nowe kroki przed publikacją); agent przygotuje go od nowa
});
// zmiany w kodzie (krok Claude Code): pliki z diffem do rozwinięcia, podgląd (adres albo plik), repozytorium i gałąź
export const ChangedFile = z.object({
  path: z.string().max(400),
  status: z.enum(["added", "modified", "deleted", "renamed"]).optional(),
  diff: z.string().max(30000).optional(),  // unified diff tego pliku
  note: z.string().max(300).optional(),    // jedno zdanie, co się zmieniło
});
export const ChangesBlock = z.object({
  type: z.literal("changes"),
  title: z.string().optional(),
  repo: z.string().optional(),             // „wlrx/custom-cookies”
  branch: z.string().optional(),
  preview: z.string().optional(),          // adres podglądu: http(s) albo file://
  summary: z.string().max(2000).optional(), // co zostało zrobione i jak sprawdzone
  files: z.array(ChangedFile).max(60),
});
// ---------- klocki kontekstu: mail (koperta), komentarz (dymek z miejscem), tabela (wiersze), wolna treść (markdown) ----------
export const MailMessage = z.object({
  from: z.string(),
  to: z.string().optional(),
  at: z.string().optional(),
  subject: z.string().optional(),
  text: z.string(),
  mine: z.boolean().optional(),
});
export const MailBlock = z.object({
  type: z.literal("mail"),
  title: z.string().optional(),
  source: Provenance.optional(),
  messages: z.array(MailMessage).min(1).max(20), // od najstarszego; ostatni jest tym, na który Piotr odpowiada
});
export const CommentBlock = z.object({
  type: z.literal("comment"),
  source: Provenance.optional(),            // app + ref = miejsce (frame w Figmie, zadanie w ClickUp, wiersz arkusza)
  author: z.string(),
  at: z.string().optional(),
  text: z.string(),
});
export const TableBlock = z.object({
  type: z.literal("table"),
  title: z.string().optional(),
  source: Provenance.optional(),
  columns: z.array(z.string()).min(1).max(12),
  rows: z.array(z.array(z.string())).max(100),
  highlightFrom: z.number().int().min(0).optional(), // od którego wiersza zaznaczyć jako nowe
});
export const FreeBlock = z.object({
  type: z.literal("free"),
  title: z.string().optional(),
  source: Provenance.optional(),
  meta: z.string().max(300).optional(),    // metadane elementu (status, lista, osoba, daty) w jednej linii; treść idzie w markdown
  markdown: z.string().max(20000),         // gdy żaden inny klocek nie pasuje: nagłówki, akapity, listy, linki, obrazki (http/https)
});
export const ListItem = z.object({
  title: z.string(),
  note: z.string().optional(),
  url: z.string().url().optional(),
  done: z.boolean().optional(),
  source: Provenance.optional(),
});
export const ListBlock = z.object({
  type: z.literal("list"),
  title: z.string().optional(),
  items: z.array(ListItem).max(50),
});
export const MediaItem = z.object({
  kind: z.enum(["image", "file", "link"]),
  url: z.string(),
  name: z.string().optional(),
  caption: z.string().optional(),
  analysis: z.string().optional(),
  mime: z.string().optional(),
  source: Provenance.optional(),
});
export const MediaBlock = z.object({
  type: z.literal("media"),
  title: z.string().optional(),
  items: z.array(MediaItem).max(20),
});
export const LinkBlock = z.object({
  type: z.literal("link"),
  links: z.array(z.object({ url: z.string(), title: z.string().optional(), source: Provenance.optional() })).max(12),
});
// paczka 69 (zadanie „Czytelna kartka kroku decyzji”, wersja B „Wybór na liście”): context = 1-2 zdania nad pytaniem (skąd sprawa, co
// znaleziono, co się stanie po decyzji); pick many = lista do zaznaczenia (tickety, maile, wpisy): każda pozycja ze zdaniem (note), propozycją
// zaznaczenia (on) i znacznikiem wątpliwości (flag, np. „niepewne”); przycisk zgody mówi czynność i liczbę („Zamknij zaznaczone (6)”),
// none = odpowiedź „nic z listy”. Zaznaczone przez Piotra pozycje stoją w picked (tylko jego, jak answer)
export const QuestionOption = z.object({
  label: z.string(),
  note: z.string().optional(),
  on: z.boolean().optional(),               // pick many: proponuję zaznaczyć
  flag: z.string().max(30).optional(),      // pick many: krótki znacznik przy pozycji („niepewne”)
});
export const QuestionBlock = z.object({
  type: z.literal("question"),
  context: z.string().max(600).optional(),
  text: z.string(),
  pick: z.enum(["one", "many"]).optional(),
  options: z.array(QuestionOption).min(2).max(30),   // pick one: do 6 przycisków; lista do zaznaczenia: do 30 pozycji
  submit: z.string().max(60).optional(),    // pick many: czynność na przycisku zgody, bez liczby („Zamknij zaznaczone”)
  none: z.string().max(60).optional(),      // pick many: odpowiedź bez zaznaczenia („Nie zamykaj nic”)
  picked: z.array(z.string()).max(30).optional(),
  recommended: z.number().int().min(0).optional(),
  why: z.string().max(300).optional(),   // paczka 31: jedno zdanie, czemu zalecana opcja; stoi przy jej przycisku z „Polecam”
  answer: z.string().optional(),
  prev: z.string().optional(),   // poprzednia odpowiedź po „Zmień odpowiedź”: agent widzi, co się zmieniło
});
// paczka 68 (zadanie „Jasne instrukcje w krokach Piotra”, wariant A „Instrukcja na wierzchu”): krok, który Piotr robi sam poza Task Hub,
// ma na wierzchu kartki cel jednym zdaniem i numerowaną instrukcję: co zrobić, gdzie, komenda do skopiowania, czego się spodziewać i przycisk
// do miejsca. „Zrobione” stoi pod instrukcją. Klocek kładzie krok agenta, od którego krok Piotra zależy (from = id tamtego kroku: link „Z kroku 03”)
// open.href: http(s), ścieżka w Task Hub (/settings) albo link do aplikacji na Macu: taskhub://settings (Ustawienia), taskhub://terminal (Terminal)
export const HOWTO_HREF = /^(https?:\/\/[^\s]+|\/(?!\/)[^\s]*|taskhub:\/\/(settings|terminal)\/?)$/i;
export const HowtoItem = z.object({
  text: z.string().min(1).max(300),        // czynność, od czasownika: „Zainstaluj Codex CLI”
  where: z.string().max(400).optional(),   // gdzie i jak, jednym zdaniem: „Terminal; pomiń, gdy …”
  cmd: z.string().max(2000).optional(),    // komenda albo tekst do wklejenia (przycisk „Kopiuj”)
  expect: z.string().max(300).optional(),  // co powinno się pokazać
  open: z.object({ label: z.string().min(1).max(60), href: z.string().max(2000).regex(HOWTO_HREF) }).optional(),   // przycisk do miejsca
});
export const HowtoBlock = z.object({
  type: z.literal("howto"),
  title: z.string().max(80).optional(),    // domyślnie „Co zrobić”
  goal: z.string().max(400).optional(),    // cel jednym zdaniem: po co i co ma być na końcu
  items: z.array(HowtoItem).min(1).max(15),
  from: z.string().max(80).optional(),     // id kroku, z którego jest instrukcja
});
export const Block = z.discriminatedUnion("type", [
  TextBlock, FactsBlock, ThreadBlock, DraftBlock, ListBlock, MediaBlock, LinkBlock, QuestionBlock, MailBlock, CommentBlock, TableBlock, FreeBlock, ChangesBlock, HowtoBlock,
]);
export type Block = z.infer<typeof Block>;
export type SheetColumn = z.infer<typeof SheetColumn>;
export type SheetPart = z.infer<typeof SheetPart>;
export type DraftSpan = z.infer<typeof DraftSpan>;
export const Blocks = z.array(Block).max(12);
// klocki kontekstu (to, na czym Piotr pracuje) kontra odpowiedź (blok draft) i pytanie
export const CONTEXT_BLOCK_TYPES = new Set(["text", "facts", "thread", "list", "media", "link", "mail", "comment", "table", "free", "changes", "howto"]);

// ---------- rekordy z bazy (kształt używany w aplikacji) ----------
export const StepStatus = z.enum(["todo", "draft", "done", "handoff"]);
export type StepStatus = z.infer<typeof StepStatus>;

export const Step = z.object({
  id: z.string(),
  taskId: z.string(),
  position: z.number().int(),
  title: z.string(),
  detail: z.string(),
  tool: z.string(),
  status: StepStatus,
  prevStatus: z.string().nullable(),
  needsApproval: z.boolean(),
  estMin: z.number().int(),
  spentSec: z.number().int(),
  spentManual: z.boolean(),
  link: z.string().nullable(),
  handoffAt: z.string().nullable(),
  doneAt: z.string().nullable(),   // kiedy krok został zrobiony (nagłówek „Zrobione HH:MM” na karcie)
  report: z.string().nullable(),
  output: z.string(),
  review: z.record(z.string(), z.unknown()).nullable(),
  blocks: Blocks.nullable(),
  blocksAt: z.string().nullable(),
  hasPrevBlocks: z.boolean().optional(),   // jest poprzednia wersja kartki (cofnięcie zmiany agenta)
  logged: z.boolean(),
  pos: z.object({ x: z.number(), y: z.number() }).nullable(),
  dependsOn: z.array(z.string()),
  // termin kroku (paczka 40): data, rodzaj i powtarzanie jak przy zadaniu; brak = krok bez terminu
  due: z.string().nullable().optional(),
  dueKind: z.enum(DUE_KINDS).optional(),
  repeat: Repeat.nullable().optional(),
  // załączniki zadania potrzebne w tym kroku (paczka 27); null = krok sprzed przypisywania (agent widzi wszystkie, „Skąd” żadnych)
  attachmentIds: z.array(z.string()).nullable().optional(),
  connectionId: z.string().nullable(),   // przez które połączenie (konto, firma) zrobić ten krok; null = agent wybiera
  filePath: z.string().nullable().optional(),   // krok „Plik na Macu”: ścieżka zapisanego pliku (tekst do skopiowania, nigdy link)
  approvedAt: z.string().nullable().optional(),     // zgoda Piotra na szkic (tylko jego kliknięcie „Zatwierdź”)
  approvedSig: z.string().nullable().optional(),    // podpis zatwierdzonej treści; inna treść = brak zgody
  sendStartedAt: z.string().nullable().optional(),  // bieg wysyłki wziął szkic (najwyżej raz)
  // trwały zapis zgody (paczka 22): kiedy i kto kliknął „Zatwierdź”, podpis i początek treści; zostaje po wysyłce, znika z cofniętą zgodą.
  // source send-run: zapis odtworzony z biegu wysyłki sprzed paczki 22 (zgoda była przed before, godzina kliknięcia nieznana)
  approval: z.object({ at: z.string().nullable(), by: z.string(), sig: z.string().optional(), excerpt: z.string().optional(), before: z.string().optional(), source: z.enum(["click", "send-run"]) }).nullable().optional(),
  agentSec: z.number().int().optional(),            // czas Claude'a na ten krok (sekundy, liczony sam: od start_step albo znacznika biegu do zamknięcia)
  agentStartedAt: z.string().nullable().optional(), // start_step agenta; zamknięcie albo oddanie kroku go kasuje
  doneBy: z.enum(["owner", "agent"]).nullable().optional(),   // kto zamknął krok; null (sprzed paczki 7) = wg narzędzia
  agentAt: z.string().nullable().optional(),        // ostatnia zmiana kroku przez agenta (kartka, szkic, zamknięcie); kropka na kafelku do pierwszego otwarcia
  openedAt: z.string().nullable().optional(),       // Piotr otworzył krok po tej zmianie
  workLevel: z.string().nullable().optional(),      // poziom pracy (strategy, analysis, execution, mechanics); null = z narzędzia
  modelPick: z.string().nullable().optional(),      // wybór Piotra na karcie: null = auto
  escalation: z.number().int().optional(),          // o ile poziomów wyżej po oddanych krokach
  waitFor: z.string().nullable().optional(),
  // czego brakowało przy oddaniu (paczka 22): folder na Macu (karta pokazuje „Dodaj folder”) albo coś od Piotra, czego mocniejszy model nie zastąpi
  // (brak dostępu, narzędzia, danych; oddany już na najwyższym poziomie). Taki krok nie wraca do agenta do nowego sygnału Piotra; ważne tylko z leftAt
  need: z.union([
    z.object({ kind: z.literal("folder"), folder: z.enum(["code", "files", "tools"]), path: z.string().max(400) }),
    z.object({ kind: z.literal("piotr") }),
    // paczka 77: GPT oddał krok, bo nie ma konektora aplikacji (ClickUp, Slack…): następny bieg robi go Claude, bez kafelka „Potrzebna pomoc”
    z.object({ kind: z.literal("claude") }),
  ]).nullable().optional(),
  leftAt: z.string().nullable().optional(),         // agent oddał krok, bo nie dał rady (nie z czekania): kafelek „Potrzebna pomoc” do następnej zmiany stanu        // oddany, bo czeka na ten krok (dowolne zadanie); do jego zrobienia nie wraca do list_work
  // paczka 84: kto robi krok (null = jak zadanie, domyślnie Claude) i kto go sprawdza po skończeniu (null = nikt); oba tylko na życzenie Piotra
  agent: z.string().nullable().optional(),
  checkBy: z.string().nullable().optional(),
  check: z.object({ by: z.string(), at: z.string(), ok: z.boolean(), notes: z.string() }).nullable().optional(),   // ostatnie sprawdzenie
  lastRun: z.object({ model: z.string().nullable(), effort: z.string().nullable(), at: z.string() }).nullable().optional(),   // „ostatnio: model · wysiłek”
  cloud: z.object({ state: z.enum(["auto", "queued", "rung", "working"]), at: z.string(), msg: z.string().optional(), from: z.string().optional(), rungAt: z.string().optional(), takenAt: z.string().optional(), seenAt: z.string().optional(), failAt: z.string().optional() }).nullable().optional(),   // „Uruchom w chmurze”: kliknięte, odpalone z Maca, wzięte przez chmurę; auto = zlecone w rozmowie, ruszy samo po krokach, na które czeka (paczka 19)
});
export type Step = z.infer<typeof Step>;

// pytanie agenta zadane w aplikacji; Piotr odpowiada w Task Hub, agent czyta odpowiedź przez konektor
export const Question = z.object({
  id: z.string(),
  taskId: z.string(),
  stepId: z.string().nullable(),
  text: z.string(),
  options: z.array(z.object({ label: z.string(), note: z.string().optional() })),
  recommended: z.number().int().nullable(),
  why: z.string().nullable().optional(),
  answer: z.string().nullable(),
  askedAt: z.string(),
  answeredAt: z.string().nullable(),
  seenAt: z.string().nullable(),
});
export type Question = z.infer<typeof Question>;

// Firma nad projektem: sfera zawodowa albo prywatna; projekt bez firmy jest prywatny. Firma po zakończeniu współpracy zostaje w archiwum (endedAt).
export const SPHERES = ["work", "private"] as const;
export type Sphere = (typeof SPHERES)[number];
export const SPHERE_LABELS: Record<Sphere, string> = { work: "zawodowa", private: "prywatna" };
export const Company = z.object({
  id: z.string(),
  name: z.string(),
  sphere: z.enum(SPHERES),
  note: z.string().nullable(),
  endedAt: z.string().nullable(),
});
export type Company = z.infer<typeof Company>;
export const Project = z.object({
  id: z.string(),
  name: z.string(),
  color: z.number().int(),
  weight: z.number().int().min(1).max(5),
  language: z.string(),
  companyId: z.string().nullable(),
});
export type Project = z.infer<typeof Project>;
// sfera projektu: z firmy; bez firmy = prywatna
export const sphereOf = (project: Pick<Project, "companyId"> | null | undefined, companies: Company[]): Sphere =>
  project?.companyId ? companies.find((c) => c.id === project.companyId)?.sphere ?? "work" : "private";

// Połączenie: aplikacja, do której agent ma dostęp, przez co (Claude w chmurze, Claude Code na komputerze, sam Task Hub),
// na jakim koncie i dla której firmy. Rura, nie klucz: bez tokenów cudzych usług. Mostek zgłasza swoje konektory sam (source bridge).
export const CONNECTION_PROVIDERS = ["claude", "claude-code", "taskhub"] as const;
export type ConnectionProvider = (typeof CONNECTION_PROVIDERS)[number];
export const CONNECTION_PROVIDER_LABELS: Record<ConnectionProvider, string> = { claude: "Claude", "claude-code": "Claude Code na komputerze", taskhub: "Task Hub" };
export const CONNECTION_KINDS = ["app", "mcp", "ical", "imap"] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
export const CONNECTION_KIND_LABELS: Record<ConnectionKind, string> = { app: "aplikacja", mcp: "konektor MCP", ical: "kalendarz iCal", imap: "skrzynka IMAP" };
export const CONNECTION_STATES = ["active", "expired", "off"] as const;
export type ConnectionState = (typeof CONNECTION_STATES)[number];
export const CONNECTION_STATE_LABELS: Record<ConnectionState, string> = { active: "działa", expired: "wygasło", off: "wyłączone" };
export const Connection = z.object({
  id: z.string(),
  app: z.string(),
  label: z.string(),
  account: z.string().nullable(),
  companyId: z.string().nullable(),
  sphere: z.enum(SPHERES),
  provider: z.enum(CONNECTION_PROVIDERS),
  kind: z.enum(CONNECTION_KINDS),
  state: z.enum(CONNECTION_STATES),
  source: z.enum(["manual", "bridge"]),
  host: z.string().nullable(),
  url: z.string().nullable(),
  meta: z.record(z.string(), z.unknown()),
  seenAt: z.string().nullable(),
});
export type Connection = z.infer<typeof Connection>;
// aplikacja z nazwy konektora: "slack" → slack, "gmail-pirxey" → gmail, "Mail" → gmail, "clickup" → clickup; nieznana → nazwa w małych literach
const APP_ALIASES: [RegExp, string][] = [
  [/slack/i, "slack"], [/gmail|\bmail|poczta|outlook/i, "gmail"], [/clickup/i, "clickup"], [/calendar|kalendarz/i, "calendar"],
  [/figma/i, "figma"], [/mural/i, "mural"], [/github/i, "github"], [/notion/i, "notion"], [/hubspot/i, "hubspot"], [/clockify/i, "clockify"],
  [/fireflies/i, "fireflies"], [/drive/i, "drive"], [/linkedin/i, "linkedin"], [/jira/i, "jira"], [/task[-_ ]?hub/i, "taskhub"], [/google|workspace/i, "google"],
];
export const appOfLabel = (label: string) => APP_ALIASES.find(([re]) => re.test(label))?.[1] ?? label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30);

export const Task = z.object({
  id: z.string(),
  ownerId: z.string(),
  projectId: z.string().nullable(),
  title: z.string(),
  titleOriginal: z.string().nullable(),  // tytuł sprzed przepisania przez agenta; null = tytuł jest Piotra
  summary: z.string(),
  source: z.string(),
  level: z.number().int().min(1).max(5),
  due: z.string().nullable(),            // YYYY-MM-DD
  dueKind: z.enum(DUE_KINDS).optional(),  // „by” = zrób do (najpóźniejsza data), „on” = w dniu (konkretny dzień); brak = „by”
  repeat: Repeat.nullable().optional(),   // powtarzanie terminu: co N dni, tygodni albo miesięcy; null = bez powtarzania
  doneAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
  noteText: z.string().nullable(),
  noteSummary: z.string().nullable(),
  noteAt: z.string().nullable(),
  pos: z.object({ x: z.number(), y: z.number() }).nullable(),
  agent: z.string().nullable().optional(),  // paczka 84: kto robi kroki tego zadania (null = Claude)
  lane: z.string().nullable().optional(),   // pole na kanwie „Pilne i szybkie” ustalone przez asystenta (src/lib/canvas/lanes.ts); null = liczone
  createdAt: z.string(),
  dependsOn: z.array(z.string()),
  steps: z.array(Step),
});
export type Task = z.infer<typeof Task>;

// Trzy rodzaje zasad: profil = dane o projekcie albo narzędziu (język, klient, kanały), zasada = krótka reguła zawsze w prompcie,
// procedura = dłuższa instrukcja podawana w całości tylko, gdy pasuje wyzwalacz (narzędzie, temat, słowo z kroku); inaczej tylko skrót w spisie.
export const RULE_KINDS = ["profile", "rule", "procedure"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
export const RULE_KIND_LABELS: Record<RuleKind, string> = { profile: "Profil", rule: "Zasada", procedure: "Procedura" };
export const Rule = z.object({
  id: z.string(),
  kind: z.enum(RULE_KINDS),
  scope: z.enum(["global", "company", "project", "tool"]),
  companyId: z.string().nullable(),         // zakres „firma”
  projectId: z.string().nullable(),
  tool: z.string().nullable(),
  originCompanyId: z.string().nullable(),   // gdzie wypracowana; null = moja
  title: z.string(),
  body: z.string(),
  trigger: z.string().nullable(),   // procedura: słowa wyzwalające po przecinku (slack, story, bug, przegląd)
  summary: z.string().nullable(),   // procedura: jedno zdanie do spisu, gdy pełna treść nie jest podawana
  visibility: z.enum(["private", "project", "shared"]),
});
export type Rule = z.infer<typeof Rule>;

export const TimeSample = z.object({ tool: z.string(), projectId: z.string().nullable(), estMin: z.number(), spentMin: z.number(), who: z.enum(["owner", "agent"]).optional() });
export type TimeSample = z.infer<typeof TimeSample>;

// ---------- narzędzia kroków: etykiety do UI, nie schematy ----------
export const TOOL_LABELS: Record<string, string> = {
  slack: "Slack", gmail: "E-mail", clickup: "ClickUp", calendar: "Kalendarz", claude: "Dokument",
  claudeapp: "Claude", code: "Claude Code", manual: "Ty", browser: "Przeglądarka", github: "GitHub", figma: "Figma", mural: "Mural",
  whatsapp: "WhatsApp", sheets: "Arkusz Google", docs: "Dokument Google", file: "Plik na Macu", cloud: "Claude w chmurze",
};
export const toolLabel = (tool: string) => TOOL_LABELS[tool] ?? tool;
// krok Piotra (narzędzie „Ty”): jego szacunki, jego czas i jego kalibracja; resztę robi Claude i liczy się czas Claude'a
export const isOwnerStep = (s: Pick<Step, "tool">) => s.tool === "manual";
// krok z kodem (Claude Code) w projekcie Task Hub (paczka 14, punkt 1): zmiany w repozytorium samej aplikacji robi wątek projektu Claude w chmurze
// (zasada „Task Hub: zmiany w kodzie robi projekt w chmurze”), więc mostek i automat go nie biorą; Piotr zleca go przyciskiem „Uruchom w chmurze”
export const APP_PROJECT_RE = /^task[\s-]?hub$/i;
// paczka 36: narzędzie „Claude w chmurze” (cloud) = krok agenta, który robi wątek projektu w chmurze („Zleć w projekcie: …”), w każdym projekcie;
// wcześniej taki krok był krokiem Piotra (manual) i wyglądał jak jego praca
export const isAppCodeStep = (s: Pick<Step, "tool">, project: string | null | undefined) => s.tool === "cloud" || (s.tool === "code" && !!project && APP_PROJECT_RE.test(project.trim()));
export const isAppProject = (project: string | null | undefined) => !!project && APP_PROJECT_RE.test(project.trim());
export const doneByOf = (s: Pick<Step, "tool" | "doneBy">): "owner" | "agent" => s.doneBy ?? (isOwnerStep(s) ? "owner" : "agent");
// krok-wybór Piotra (Wybierz…, Zdecyduj…, Ustal…): bez pytania na kartce „Zrobione” pyta „Co wybrałeś?” (wynik kroku), a get_task pokazuje
// jego kartkę po zrobieniu (paczka 9). Tu, nie w stepcard.ts: ten plik importuje komponent kliencki, a stepcard ciągnie node:crypto.
// (?=…|$), nie \b: po „ę” granica słowa nie działa; przecinek, dwukropek i średnik po słowie też liczą się jako koniec słowa
export const DECISION_TITLE_RE = /^(wybierz|zdecyduj|ustal|wybór|decyzja|zatwierdź)(?=[\s,:;]|$)/i;
// paczka 79: kartka kroku Piotra, którą trzeba jeszcze ułożyć. Od paczki 75 kroki agenta biegną równolegle i nie ruszają cudzych kartek,
// więc kartki kroku decyzji nikt nie wypełniał: Piotr dostawał sam przycisk „Zrobione” i pole „Co wybrałeś?”. Krok decyzji bez pytania
// i inny krok Piotra po krokach agenta z pustą kartką dostaje osobną pozycję kolejki, która układa kartkę (cel, pytania z opcjami albo instrukcja)
export const needsOwnerCard = (s: Pick<Step, "tool" | "title" | "status" | "dependsOn" | "blocks">) => {
  if (s.tool !== "manual" || s.status !== "todo") return false;
  const blocks = s.blocks ?? [];
  return DECISION_TITLE_RE.test(s.title.trim()) ? !blocks.some((b) => b.type === "question") : s.dependsOn.length > 0 && !blocks.length;
};
// „w ClickUpie”, „na Slacku”: dokąd idzie treść, odmienione; nieznana aplikacja dostaje „· Nazwa”
export const TOOL_IN: Record<string, string> = {
  clickup: "w ClickUpie", slack: "na Slacku", gmail: "mailem", calendar: "w kalendarzu", github: "na GitHubie", figma: "w Figmie", mural: "w Muralu", whatsapp: "na WhatsAppie",
  sheets: "w arkuszu Google", docs: "w dokumencie Google", file: "na Macu",
};
export const inApp = (app: string) => TOOL_IN[app] ?? `· ${toolLabel(app)}`;
// nazwa aplikacji do pokazania: etykieta znanego narzędzia, a nieznana tak, jak napisał ją agent („Notion”), nie klucz małymi literami
export const appName = (app: string) => { const k = normalizeTool(app, ""); return TOOL_LABELS[k] ?? (app.trim() || k); };
// aplikacje Google: jeden konektor „google-…” z Claude Code obsługuje pocztę, kalendarz i Dysk (arkusz i dokument idą przez Dysk)
export const GOOGLE_APPS = new Set(["gmail", "calendar", "drive", "sheets", "docs"]);
export const isGoogleApp = (app: string) => GOOGLE_APPS.has(appOfLabel(normalizeTool(app, "")));
export const openLabel = (app: string) => "Otwórz " + (app === "gmail" ? "w Gmailu" : TOOL_IN[app] ?? "w " + toolLabel(app));
export const TOOL_KEYS = Object.keys(TOOL_LABELS);
// Klucz narzędzia przy zapisie: agent i formularze podają czasem etykietę („Claude Code”, „Ty”) albo alias (claude-code, e-mail);
// bez tego ten sam agent liczył się jako dwa narzędzia, a chip kroku był szary. Nieznany napis zostaje (małymi literami).
const TOOL_ALIASES: Record<string, string> = {
  chmura: "cloud", "w chmurze": "cloud", "claude cloud": "cloud",
  "claude-code": "code", "claude_code": "code", "claudecode": "code", "kod": "code",
  piotr: "manual", me: "manual", ja: "manual", "ręcznie": "manual", recznie: "manual", human: "manual",
  email: "gmail", mail: "gmail", poczta: "gmail", outlook: "gmail",
  "google calendar": "calendar", gcal: "calendar",
  document: "claude", "claude app": "claudeapp", "claude.ai": "claudeapp", "aplikacja claude": "claudeapp",
  "przegladarka": "browser", web: "browser",
  arkusz: "sheets", "google sheets": "sheets", "google docs": "docs",
  git: "github",
  plik: "file",   // tylko „plik”: „dysk” to Dysk Google
};
const LABEL_KEYS: Record<string, string> = Object.fromEntries(Object.entries(TOOL_LABELS).map(([k, l]) => [l.toLowerCase(), k]));
export function normalizeTool(input: string | null | undefined, fallback = "manual"): string {
  const raw = (input ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!raw) return fallback;
  return TOOL_LABELS[raw] ? raw : TOOL_ALIASES[raw] ?? LABEL_KEYS[raw] ?? raw;
}
// kroki robione poza aplikacją (hand-off do Claude / Claude Code)
export const EXTERNAL_TOOLS = new Set(["claudeapp", "code", "cloud"]);

// Paczka 84: agenci, którzy mogą pracować w Task Hub. Domyślnie wszystko robi Claude; GPT (Codex na Macu) tylko na życzenie Piotra.
// Klucz w bazie (tasks.agent, steps.agent, steps.check_by); null = domyślny (Claude). Agent lokalny = darmowy model w Ollamie na Macu, uruchamiany przez Codex (--oss), bez internetu.
export const AGENTS = ["claude", "gpt", "local"] as const;
export type AgentKey = (typeof AGENTS)[number];
export const AGENT_LABELS: Record<AgentKey, string> = { claude: "Claude", gpt: "GPT", local: "Lokalny" };
export const AGENT_LETTERS: Record<AgentKey, string> = { claude: "C", gpt: "G", local: "L" };
export function agentKey(v: unknown): AgentKey | null {
  const k = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (k === "claude" || k === "anthropic") return "claude";
  if (k === "gpt" || k === "codex" || k === "openai" || k === "chatgpt") return "gpt";
  if (k === "local" || k === "lokalny" || k === "ollama" || k === "oss") return "local";
  return null;
}
