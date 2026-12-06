// Mostek (wzorzec z Project Hub): co kilkanaście sekund pyta Task Hub tanim HTTP (zero tokenów), a gdy czeka praca,
// bierze bieg na wyłączność i uruchamia Claude Code na subskrypcji z konektorem Task Hub. Limit, wylogowanie i błędy
// zgłasza do Task Hub i odczekuje. Serwer podaje prompt i adres konektora, więc zmiany w zasadach nie wymagają nowej aplikacji.
// Mostek v2 (0.1.7): najpierw wysyłki zatwierdzonych szkiców (osobny bieg z jednym konektorem albo commit robiony przez
// aplikację), potem praca. Każdy bieg ma własny token biegu i zasady z Policy (nigdy bypassPermissions); „Zatrzymaj”
// przerywa bieg i wstrzymuje nowe na 10 minut.
// Paczka 12: model, wysiłek i model zapasowy biegu dobiera Task Hub (poziom kroku); przy limicie modelu następny bieg idzie na zapasowym,
// a gdy w limicie są wszystkie potrzebne modele, Task Hub odpowiada 429 z godziną powrotu.
// Paczka 13: kroki kliknięte „Uruchom w chmurze” mostek tylko odpala w chmurze (ringCloud); kodu Task Hub na Macu nie zmienia.
// Paczka 40: drugi wykonawca, Codex CLI. Mostek co kilka minut sprawdza, czy Codex jest zainstalowany i zalogowany kontem ChatGPT,
// i zgłasza to w pulsie (codex=ready|auth|missing). Gdy Piotr wybrał w Task Hub „GPT”, serwer daje bieg z runner=codex i mostek
// uruchamia codex exec zamiast Claude Code; wysyłki i kroki z aplikacjami z konta Claude dalej robi Claude.
// Paczka 75 (0.1.29): kilka biegów naraz (Ustawienia → „Ile rzeczy naraz”, domyślnie 5). Każdy bieg bierze z Task Hub jedną pozycję
// kolejki (krok, rozpisanie, wiadomość); Task Hub pilnuje, żeby dwa biegi nie pracowały w tym samym kroku, a krok ze strzałką od
// niezrobionego kroku nie wchodzi do kolejki. Wysyłki zatwierdzonych szkiców idą po jednej naraz (commit w repozytorium nie znosi dwóch naraz).
import Foundation

// pozycja kolejki z pulsu (paczka 75): klucz, odcisk treści, czy da się ją teraz wziąć
struct WorkItem { var key: String; var sig: String; var free: Bool }

struct BridgeWork {
    var pending: Int
    var sends: Int           // zatwierdzone szkice gotowe do wysyłki
    var work: Int            // reszta pracy
    var pollMs: Int
    var runBridge: String?   // kto trzyma otwarty bieg (inny komputer), nil = wolne
    var key: String = ""     // odcisk listy pracy (serwer v2); pusty = nie wiadomo
    var cloud: Int = 0       // kroki kliknięte „Uruchom w chmurze”, do odpalenia (paczka 13)
    var cloudTrigger: String = ""
    var liveSocket: String = ""   // paczka 60: kanał sygnału w chwili zmiany (pusty = serwer go nie daje, pytamy co pollMs)
    var liveTopic: String = ""
    var liveSafeMs: Int = 0       // przy działającym kanale pytamy sami najwyżej co tyle
    var stamp: String = ""        // skrót odcisku bazy: zmiana bez sygnału = kanał nie działa
    var parallel = false          // paczka 75: serwer umie biegi naraz (podał slots)
    var items: [WorkItem] = []
    var sendsFree = 0
}

// jeden trwający bieg (paczka 75: może ich być kilka naraz)
@MainActor
final class RunSlot {
    let id: String
    let kind: Bridge.Kind
    let item: String?          // pozycja kolejki, którą bieg wziął (nil = stary serwer: cała kolejka)
    let sig: String?
    let label: String
    var detail = ""
    var runner: ProcessRunner? = nil
    var gitSend: GitSend? = nil
    var userStopped = false
    var serverStopped = false
    var bridgeOff = false      // mostek wyłączony w trakcie biegu
    var planFailed = false
    var task: Task<Void, Never>? = nil
    init(id: String, kind: Bridge.Kind, item: String?, sig: String?, label: String) { self.id = id; self.kind = kind; self.item = item; self.sig = sig; self.label = label }
    func kill(_ why: String, wait: Bool = false) { runner?.kill(why, wait: wait); gitSend?.cancel() }
}

@MainActor
final class Bridge: ObservableObject {
    enum State: String { case off, idle, running, limit, auth, error, offline, stopped }
    enum Outcome: String { case done, error, limit, auth, busy, stopped, nothing }
    enum Kind: String { case work, send }

    @Published private(set) var state: State = .off
    @Published private(set) var detail = ""          // ostatnia informacja dla człowieka
    @Published private(set) var pending = 0
    @Published private(set) var lastPoll: Date? = nil
    @Published private(set) var until: Date? = nil   // kiedy znów próbować po limicie / błędzie / zatrzymaniu
    @Published private(set) var busyBy: String? = nil
    @Published private(set) var runs = 0             // udane biegi od startu
    @Published private(set) var isRunningNow = false // trwa bieg (Claude albo commit): „Zatrzymaj bieg” w menu i w powiadomieniu
    @Published private(set) var runLabel = ""        // co robi bieg, po ludzku (przy kilku: ile ich i co)
    @Published private(set) var running = 0          // paczka 75: ile biegów trwa teraz
    private(set) var slots: [RunSlot] = []
    @Published private(set) var codexState: CodexCLI.State? = nil   // nil = jeszcze nie sprawdzone
    @Published private(set) var codexNote = ""
    @Published private(set) var localReady: Bool? = nil   // paczka 84: agent lokalny (Ollama z modelem); nil = jeszcze nie sprawdzone
    @Published private(set) var localNote = ""
    private var claudeCheckAt: Date? = nil
    private var claudeOut = false   // ostatni bieg albo próba Claude Code skończyły się wylogowaniem (paczka 73)

    private let store: Store
    private var loopTask: Task<Void, Never>? = nil
    private var sleeper: Task<Void, Never>? = nil
    private var wakeAsked = false                    // bieg się skończył w trakcie pytania: następne czekanie od razu przerwane
    // paczka 75: pozycje, które po udanym biegu wyglądają tak samo (bieg niczego nie ruszył): nie bierzemy ich od razu znowu
    private var doneSig: [String: String] = [:]      // pozycja → odcisk z chwili, gdy jej bieg skończył się udanie
    private var avoid: [String: (sig: String, until: Date)] = [:]
    private var lastWorkKey: String? = nil           // odcisk listy pracy, z którą ruszył ostatni udany bieg pracy
    private var stuckKey: String? = nil              // ta sama lista pracy po udanym biegu: bieg niczego nie ruszył, nie powtarzamy go od razu
    private var stuckUntil: Date? = nil
    private let stuckHold: Double = 20 * 60
    private var probe: Probe? = nil                  // ostatnia próba Claude Code (narzędzia, konektory, tryb)
    private var noSendsUntil: Date? = nil            // serwer nie dał wysyłki (204): przez chwilę nie pytamy
    private var lastReport: Date? = nil              // kiedy ostatnio zgłoszono listę konektorów do rejestru połączeń
    private var cloudNext: Date? = nil               // odpalenie chmury po błędzie: nie częściej niż co kilka minut
    private var codexAt: Date? = nil                 // ostatnie sprawdzenie Codex (instalacja i logowanie)
    private let codexEvery: Double = 10 * 60
    private let reportEvery: Double = 6 * 3600
    private let probeEvery: Double = 6 * 3600
    private let stopHold: Double = 10 * 60

    // paczka 60: sygnał z bazy budzi mostek od razu; bez niego mostek pyta co pollMs jak dotąd
    private lazy var live = LiveSignal { [weak self] table in self?.signal(table) }
    private var liveBroken = false                   // zmiana w bazie bez sygnału: do końca tej sesji aplikacji pytamy co pollMs
    private var prevStamp = ""
    private var prevPoll: Date? = nil
    private var prevJoined = false

    init(store: Store) { self.store = store }

    // sygnał zmiany: gdy mostek czeka, przerwij czekanie i zapytaj od razu (ślad biegu i fakty nie zmieniają listy pracy)
    private func signal(_ table: String) {
        if table == "bridge_runs" || table == "facts" { return }
        if state == .idle && slots.isEmpty { sleeper?.cancel(); return }
        // paczka 75: przy trwających biegach każdy ich zapis daje sygnał; pytamy wtedy najwyżej co 30 s i tylko przy wolnym miejscu
        // (koniec biegu budzi pętlę sam), żeby biegi naraz nie mnożyły pełnych przeliczeń listy pracy na Vercelu
        guard state == .running && slots.count < par else { return }
        let left = 30 - Date().timeIntervalSince(lastPoll ?? .distantPast)
        if left <= 0 { sleeper?.cancel(); return }
        guard lateWake == nil else { return }
        lateWake = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(left * 1_000_000_000))
            self?.lateWake = nil
            self?.sleeper?.cancel()
        }
    }
    private var lateWake: Task<Void, Never>? = nil

    var active: Bool { loopTask != nil }
    // ile biegów naraz: z Ustawień (1–10)
    var par: Int { min(Config.parallelMax, max(1, store.cfg.parallel)) }

    // po każdej zmianie listy biegów: stan, etykieta, powiadomienie
    private func slotsChanged() {
        let was = running
        running = slots.count
        isRunningNow = !slots.isEmpty
        if slots.count == 1 { runLabel = slots[0].label; detail = slots[0].detail }
        else if slots.count > 1 { runLabel = "\(slots.count) biegi naraz: " + slots.map { $0.label }.joined(separator: " · "); detail = "" }
        else { runLabel = "" }
        if slots.isEmpty { if state == .running { state = .idle } } else if state == .idle { state = .running }
        if was == 0 && !slots.isEmpty { Notifier.shared.runStarted(label: runLabel) }
        if slots.isEmpty && was > 0 { Notifier.shared.runEnded() }
    }
    private func slot(_ id: String) -> RunSlot? { slots.first { $0.id == id } }

    var statusLine: String {
        switch state {
        case .off: return store.configured ? "wyłączony" : "nie połączony: podaj adres i token"
        case .idle:
            if pending > 0 { return "czuwa, czeka \(pending)" + (busyBy.map { " (pracuje \($0))" } ?? "") }
            return "czuwa, nic nie czeka"
        case .running:
            if slots.count > 1 { return "pracuje naraz nad \(slots.count) rzeczami (najwyżej \(par))" }
            return (runLabel.isEmpty ? "Claude pracuje" : runLabel) + (detail.isEmpty ? "" : " · \(detail)")
        case .limit: return (detail.hasPrefix("limit modeli") ? detail : "limit Claude") + (until.map { ", wracam \(ClaudeCLI.hhmm($0))" } ?? "")
        case .auth: return "Claude Code wylogowany: w Terminalu wpisz claude, potem /login"
        case .error: return "błąd: \(detail)"
        case .offline: return "brak połączenia z Task Hub: \(detail)"
        case .stopped: return "zatrzymany przez Ciebie" + (until.map { ", wracam o \(ClaudeCLI.hhmm($0))" } ?? "")
        }
    }

    func start() {
        guard loopTask == nil else { return }
        guard store.configured else { state = .off; detail = "Podaj adres i token w Ustawieniach."; return }
        state = .idle
        detail = "Sprawdzam, co czeka…"
        until = nil
        Policy.cleanRunDir()
        Log.write("mostek start → \(store.baseURL) · komputer: \(store.cfg.name)")
        loopTask = Task { [weak self] in await self?.loop() }
    }

    func stop() {
        loopTask?.cancel()
        loopTask = nil
        sleeper?.cancel()
        live.stop()
        for s in slots { s.bridgeOff = true; s.kill("mostek zatrzymany", wait: true) }
        if state != .off { Log.write("mostek stop") }
        state = .off
        detail = ""
    }

    func restart() {
        stop()
        start()
    }

    // zamknięcie aplikacji: pętla nie dożyje końca biegu, więc koniec zgłaszamy tu, czekając najwyżej 3 s.
    // Bez tego bieg wisiał w Task Hub do wygaśnięcia (15 min), krok pokazywał „Claude pracuje”, a mostek nie brał nowej pracy
    func shutdown() {
        let ids = slots.map { $0.id }
        stop()
        // paczka 75: każdy trwający bieg zgłaszamy jako przerwany, razem najwyżej 3 s
        let group = DispatchGroup()
        for id in ids {
            guard let url = URL(string: store.baseURL + "/api/bridge/run/\(id)") else { continue }
            var r = URLRequest(url: url)
            r.httpMethod = "PATCH"
            r.timeoutInterval = 3
            r.setValue("Bearer \(store.cfg.token.trimmingCharacters(in: .whitespaces))", forHTTPHeaderField: "Authorization")
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.setValue(ClaudeCLI.userAgent, forHTTPHeaderField: "User-Agent")
            r.httpBody = try? JSONSerialization.data(withJSONObject: ["outcome": Outcome.stopped.rawValue, "note": "aplikacja Task Hub zamknięta w trakcie biegu"])
            group.enter()
            URLSession.shared.dataTask(with: r) { _, _, _ in group.leave() }.resume()
        }
        guard !ids.isEmpty else { return }
        let ok = group.wait(timeout: .now() + 3) == .success
        Log.write("biegi \(ids.map { String($0.prefix(8)) }.joined(separator: ", ")): " + (ok ? "zgłoszone jako przerwane (zamknięcie aplikacji)" : "nie zdążyłem zgłosić przerwania, Task Hub zamknie je sam po 15 min"))
    }

    // „Sprawdź teraz”: przerwij czekanie, zapomnij o odłożonym terminie (także po „Zatrzymaj”)
    func poke() {
        guard active else { return }
        if state == .limit || state == .auth || state == .error || state == .offline || state == .stopped { state = .idle }
        claudeCheckAt = nil   // „Sprawdź teraz” od razu sprawdza też, czy Claude Code jest zalogowany
        until = nil
        noSendsUntil = nil
        stuckKey = nil     // „Sprawdź teraz” puszcza też pracę, która ostatnio stała w miejscu
        lastReport = nil   // „Sprawdź teraz” odświeża też rejestr połączeń
        codexAt = nil      // i stan Codex
        avoid = [:]        // i pozycje odłożone po biegu, który ich nie ruszył
        sleeper?.cancel()
    }

    // „Zatrzymaj” z powiadomienia albo z menu: przerwij bieg, zgłoś „stopped” i nie bierz nowych biegów przez 10 minut
    // paczka 75: zatrzymuje wszystkie biegi tego Maca (jeden bieg zatrzymasz w Task Hub, przy nim na liście „Pracuje teraz”)
    func cancelRun() {
        guard isRunningNow else { return }
        for s in slots { s.userStopped = true; s.kill("zatrzymany przez Ciebie") }
        detail = slots.count > 1 ? "zatrzymuję \(slots.count) biegi…" : "zatrzymuję bieg…"
        Log.write("bieg: zatrzymany przez Ciebie" + (slots.count > 1 ? " (wszystkie: \(slots.count))" : ""))
    }

    // Rejestr połączeń w Task Hub: po starcie i co kilka godzin wysyła listę serwerów MCP, które widzi Claude Code na tym Macu
    // (nazwy, adresy, stan; żadnych tokenów). Dzięki temu agent wie, czym dysponuje z tego komputera, a Task Hub ma gotową konfigurację dla nowego silnika.
    private func reportConnections() async {
        if let l = lastReport, Date().timeIntervalSince(l) < reportEvery { return }
        guard let bin = ClaudeCLI.find(store.cfg.claude) else { return }
        lastReport = Date()
        guard var servers = await ClaudeCLI.mcpList(bin) else { Log.write("rejestr połączeń: claude mcp list nie odpowiedział"); return }
        // serwery z folderów z narzędziami (Pirxey World): claude mcp list w work/ ich nie zna; stan z ostatniej próby
        for t in ToolFolders.enabled(store.cfg) where !servers.contains(where: { $0.name == t.name }) {
            let st = probe?.info.servers.first { Policy.norm($0.name) == t.name }?.status ?? "unknown"
            servers.append(ClaudeCLI.McpServer(name: t.name, target: t.target, transport: t.transport, ok: st == "connected", status: st == "connected" ? "Connected" : st))
        }
        let list: [[String: Any]] = servers.map { s in
            var d: [String: Any] = ["name": s.name, "transport": s.transport, "ok": s.ok, "status": s.status]
            if s.target.hasPrefix("http") { d["url"] = s.target } else { d["command"] = s.target }
            return d
        }
        do {
            let (code, j) = try await request("POST", "/api/bridge/connections", body: ["host": store.cfg.name, "servers": list])
            if code == 200 {
                let n = { (k: String) -> Int in (j[k] as? Int) ?? 0 }
                Log.write("rejestr połączeń: \(servers.count) konektorów (nowe \(n("added")), odświeżone \(n("updated")), wyłączone \(n("off")))")
            } else {
                Log.write("rejestr połączeń: HTTP \(code)")
            }
        } catch {
            Log.write("rejestr połączeń: \(error.localizedDescription)")
        }
    }

    // ---------- pętla ----------
    private func nap(_ seconds: Double) async {
        if wakeAsked { wakeAsked = false; return }
        let t = Task<Void, Never> {
            do { try await Task.sleep(nanoseconds: UInt64(max(1, seconds) * 1_000_000_000)) } catch {}
        }
        sleeper = t
        await t.value
        sleeper = nil
    }

    private func loop() async {
        var lastErr = ""
        while !Task.isCancelled {
            var wait = 15.0
            do {
                // paczka 73: po wylogowaniu Claude Code stan „wylogowany” zostaje w Task Hub (zamiast „weźmie w ciągu minuty”), aż Claude znów zadziała
                if let u = until, Date() >= u { until = nil; if !claudeOut { state = slots.isEmpty ? .idle : .running; detail = "Próbuję ponownie." } }
                // wylogowany: co 5 minut krótkie sprawdzenie, bo praca może iść do GPT i bieg Claude'a długo nie przyjdzie
                if claudeOut, (claudeCheckAt.map { Date().timeIntervalSince($0) >= 5 * 60 } ?? true), let bin = ClaudeCLI.find(store.cfg.claude) {
                    claudeCheckAt = Date()
                    if await ClaudeCLI.loggedIn(bin) == true {
                        claudeOut = false
                        probe = nil
                        if state == .auth { state = .idle; detail = "" }
                        Log.write("Claude Code znowu zalogowany")
                    }
                }
                await refreshCodex()
                let w = try await poll()
                lastPoll = Date()
                pending = w.pending
                busyBy = w.runBridge
                if w.pollMs > 0 { wait = Double(w.pollMs) / 1000 }
                // paczka 60: kanał zmian. Zmiana w bazie, o której nie było sygnału od poprzedniego pytania, znaczy, że sygnał nie dochodzi
                let now = Date()
                if prevJoined && !liveBroken && !prevStamp.isEmpty && !w.stamp.isEmpty && w.stamp != prevStamp && (live.lastSignal ?? .distantPast) < (prevPoll ?? now) {
                    liveBroken = true
                    Log.write("sygnał: zmiana w Task Hub bez sygnału, wracam do pytania co \(Int(wait)) s")
                }
                if !w.liveSocket.isEmpty && !w.liveTopic.isEmpty && !liveBroken { live.ensure(socket: w.liveSocket, topic: w.liveTopic) } else { live.stop() }
                if live.joined && !liveBroken && w.liveSafeMs > 0 { wait = max(wait, Double(w.liveSafeMs) / 1000) }
                prevStamp = w.stamp; prevPoll = now; prevJoined = live.joined
                lastErr = ""
                if state == .offline { state = slots.isEmpty ? .idle : .running }
                await reportConnections()
                // „Uruchom w chmurze”: Piotr kliknął krok w Task Hub, a zrobi go wątek projektu Claude w chmurze; Mac tylko go odpala (bez pracy tutaj)
                if w.cloud > 0 && !w.cloudTrigger.isEmpty && (cloudNext.map { Date() >= $0 } ?? true) && !Task.isCancelled { await ringCloud(w.cloudTrigger) }
                if w.parallel {
                    await claimMany(w)
                } else {
                    await legacyOnce(w)
                }
            } catch let e as BridgeError {
                let msg = e.errorDescription ?? "błąd"
                if msg != lastErr { Log.write(msg) }
                lastErr = msg
                if case .auth = e {
                    state = .auth
                    detail = "Task Hub odrzucił token mostka. Utwórz nowy w Ustawieniach Task Hub."
                    wait = 60
                } else {
                    state = .offline
                    detail = msg
                    wait = 30
                }
            } catch {
                state = .offline
                detail = error.localizedDescription
                wait = 30
            }
            if Task.isCancelled { break }
            await nap(wait)
        }
    }

    // paczka 75: biegi naraz. Najpierw jedna wysyłka (gdy żadna nie trwa), potem tyle biegów pracy, ile jest wolnych miejsc
    // i wolnych pozycji; pozycję wybiera Task Hub (pierwszą w kolejności, która nie koliduje z trwającymi biegami)
    private func claimMany(_ w: BridgeWork) async {
        let now = Date()
        // pozycja, która po udanym biegu wygląda tak samo: bieg niczego nie ruszył, więc nie bierzemy jej od razu (do zmiany, „Sprawdź teraz” albo 20 minut)
        for (k, sig) in doneSig {
            if let it = w.items.first(where: { $0.key == k }), it.sig == sig { avoid[k] = (sig, now.addingTimeInterval(stuckHold)) }
        }
        doneSig = [:]
        avoid = avoid.filter { k, v in v.until > now && w.items.contains { $0.key == k && $0.sig == v.sig } }
        guard until == nil, !Task.isCancelled else { return }
        var room = par - slots.count
        if room > 0 && w.sends > 0 && w.sendsFree > 0 && !slots.contains(where: { $0.kind == .send }) && (noSendsUntil.map { now >= $0 } ?? true) {
            let o = await claim(.send)
            if o == .nothing { noSendsUntil = Date().addingTimeInterval(60) }
            if o == .done { room -= 1 }
        }
        var free = w.items.filter { $0.free && avoid[$0.key] == nil }.count
        while room > 0 && free > 0 && until == nil && !Task.isCancelled {
            let o = await claim(.work)
            guard o == .done else { break }
            room -= 1; free -= 1
        }
        if slots.isEmpty && state == .idle {
            detail = !avoid.isEmpty && w.items.allSatisfy({ !$0.free || avoid[$0.key] != nil }) && w.work > 0
                ? "ostatni bieg nie ruszył czekającej pracy; ponowię po zmianie w zadaniach albo o \(ClaudeCLI.hhmm(avoid.values.map { $0.until }.min() ?? now))" : ""
        }
    }

    // stary serwer (bez biegów naraz): jeden bieg na całą kolejkę, jak do 0.1.28
    private func legacyOnce(_ w: BridgeWork) async {
        // po udanym biegu pracy lista pracy bez zmian (np. krok oddany przez leave_step): kolejny bieg zrobiłby to samo,
        // więc praca czeka do zmiany listy, „Sprawdź teraz” albo 20 minut
        if let k = lastWorkKey {
            lastWorkKey = nil
            if !k.isEmpty && k == w.key { stuckKey = k; stuckUntil = Date().addingTimeInterval(stuckHold) }
        }
        if let k = stuckKey, k != w.key || Date() >= (stuckUntil ?? Date()) { stuckKey = nil }
        guard slots.isEmpty else { return }
        if w.runBridge == nil && until == nil && (w.sends > 0 || w.work > 0) {
            var o = Outcome.nothing
            if w.sends > 0 && (noSendsUntil.map { Date() >= $0 } ?? true) {
                o = await claim(.send)
                if o == .nothing { noSendsUntil = Date().addingTimeInterval(60) }
            }
            if o == .nothing && w.work > 0 && until == nil && !Task.isCancelled {
                if stuckKey == nil {
                    o = await claim(.work)
                    if o == .done { pendingKey = w.key }
                } else if state == .idle {
                    detail = "ostatni bieg nie ruszył czekającej pracy; ponowię po zmianie w zadaniach albo o \(ClaudeCLI.hhmm(stuckUntil ?? Date()))"
                }
            }
        } else if state == .idle {
            detail = ""
        }
    }
    private var pendingKey: String? = nil   // odcisk listy pracy biegu starego serwera: po udanym końcu staje się lastWorkKey

    // ---------- HTTP ----------
    private func request(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> (Int, [String: Any]) {
        let data = body.flatMap { try? JSONSerialization.data(withJSONObject: $0) }
        return try await requestRaw(method, path, data: data)
    }

    private func requestRaw(_ method: String, _ path: String, data: Data?, type: String = "application/json", timeout: TimeInterval = 30) async throws -> (Int, [String: Any]) {
        guard let url = URL(string: store.baseURL + path) else { throw BridgeError.bad("zły adres Task Hub") }
        var r = URLRequest(url: url)
        r.httpMethod = method
        r.timeoutInterval = timeout
        r.setValue("Bearer \(store.cfg.token.trimmingCharacters(in: .whitespaces))", forHTTPHeaderField: "Authorization")
        r.setValue(type, forHTTPHeaderField: "Content-Type")
        r.setValue(ClaudeCLI.userAgent, forHTTPHeaderField: "User-Agent")
        if let d = data { r.httpBody = d }
        let pair: (Data, URLResponse)
        do { pair = try await URLSession.shared.data(for: r) } catch { throw BridgeError.network(error.localizedDescription) }
        let (body, resp) = pair
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        let json = ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any]) ?? [:]
        if code == 401 { throw BridgeError.auth((json["error"] as? String) ?? "401") }
        return (code, json)
    }

    private func poll() async throws -> BridgeWork {
        var items = [
            URLQueryItem(name: "host", value: store.cfg.name),
            URLQueryItem(name: "runner", value: "claude"),
            URLQueryItem(name: "state", value: state.rawValue),
            URLQueryItem(name: "v", value: ClaudeCLI.bridgeVersion),
            // odcisk folderów i narzędzi z Ustawień: po zmianie Task Hub znowu daje kroki oddane z braku dostępu (paczka 22)
            URLQueryItem(name: "access", value: store.cfg.accessKey),
        ]
        // stan Codex (paczka 40): od niego Task Hub zależy, czy przełącznik GPT kieruje pracę do Codex
        if let c = codexState { items.append(URLQueryItem(name: "codex", value: c.rawValue)) }
        if let l = localReady { items.append(URLQueryItem(name: "local", value: l ? "ready" : "missing")) }   // paczka 84
        if let u = until { items.append(URLQueryItem(name: "until", value: ISO8601DateFormatter().string(from: u))) }
        items.append(URLQueryItem(name: "par", value: String(par)))   // paczka 75: ile biegów naraz
        var c = URLComponents()
        c.queryItems = items
        let (code, j) = try await request("GET", "/api/bridge/work?" + (c.percentEncodedQuery ?? ""))
        guard code == 200 else { throw BridgeError.http(code, (j["error"] as? String) ?? "") }
        let run = j["run"] as? [String: Any]
        let who: String? = run.map { ($0["bridge"] as? String) ?? "inny komputer" }
        let pending = (j["pending"] as? Int) ?? 0
        let sends = (j["sends"] as? Int) ?? 0
        let work = (j["work"] as? Int) ?? max(0, pending - sends)   // serwer bez v2: wszystko to praca
        let cloud = j["cloud"] as? [String: Any]
        let lv = j["live"] as? [String: Any]
        let sl = j["slots"] as? [String: Any]
        let its = ((sl?["items"] as? [Any]) ?? []).compactMap { $0 as? [String: Any] }.compactMap { d -> WorkItem? in
            guard let k = d["key"] as? String else { return nil }
            return WorkItem(key: k, sig: (d["sig"] as? String) ?? "", free: (d["free"] as? Bool) ?? false)
        }
        var bw = BridgeWork(pending: pending, sends: sends, work: work, pollMs: (j["pollMs"] as? Int) ?? 0, runBridge: who, key: (j["key"] as? String) ?? "",
                          cloud: (cloud?["count"] as? Int) ?? 0, cloudTrigger: (cloud?["trigger"] as? String) ?? "",
                          liveSocket: (lv?["socket"] as? String) ?? "", liveTopic: (lv?["topic"] as? String) ?? "", liveSafeMs: (lv?["safeMs"] as? Int) ?? 0,
                          stamp: (j["stamp"] as? String) ?? "")
        if sl != nil { bw.parallel = true; bw.items = its; bw.sendsFree = (sl?["sendsFree"] as? Int) ?? 0 }
        return bw
    }

    private func touch(_ id: String, note: String?, model: String? = nil) async {
        var body: [String: Any] = [:]
        if let n = note { body["note"] = String(n.prefix(200)) }
        if let m = model { body["model"] = String(m.prefix(64)) }
        guard let r = try? await request("PATCH", "/api/bridge/run/\(id)", body: body) else { return }
        // cancel: Piotr zatrzymał ten bieg w Task Hub („Zatrzymaj” w dymku pracy) albo wycofał zgodę na szkic tej wysyłki („Zatrzymaj” na karcie), więc bieg kończy się od razu
        if (r.1["cancel"] as? Bool) == true, let s = slot(id), !s.serverStopped, !s.userStopped {
            s.serverStopped = true
            s.kill("zatrzymany w Task Hub")
            s.detail = "zatrzymuję bieg (zatrzymany w Task Hub)…"
            Log.write("bieg \(id.prefix(8)): zatrzymany w Task Hub")
        }
    }

    // odpalenie chmury: krótki bieg Claude Code z samym RemoteTrigger; wynik idzie do Task Hub (ok = zlecenia odpalone, błąd = notatka w zadaniu)
    private func ringCloud(_ trigger: String) async {
        guard let bin = ClaudeCLI.find(store.cfg.claude) else { cloudNext = Date().addingTimeInterval(300); return }
        let was = detail
        detail = "odpalam Claude w chmurze…"
        let r = await ClaudeCLI.ringCloud(bin, trigger: trigger)
        detail = was
        cloudNext = Date().addingTimeInterval(r.ok ? 30 : 300)
        Log.write(r.ok ? "chmura: odpalone zadanie \(trigger)" : "chmura: nie odpaliłem (\(r.note)), ponowię o \(ClaudeCLI.hhmm(cloudNext ?? Date()))")
        _ = try? await request("POST", "/api/bridge/cloud", body: r.ok ? ["ok": true] : ["ok": false, "note": r.note])
    }

    // Codex: zainstalowany? zalogowany kontem ChatGPT? Po starcie, co 10 minut, po „Sprawdź teraz” i po biegu, który trafił na wylogowanie
    func refreshCodex(force: Bool = false) async {
        if !force, let a = codexAt, Date().timeIntervalSince(a) < codexEvery { return }
        codexAt = Date()
        guard let bin = CodexCLI.find(store.cfg.codex) else {
            if codexState != .missing { Log.write("Codex: nie ma go na tym Macu") }
            codexState = .missing
            codexNote = "nie znaleziono Codex CLI"
            localReady = false   // paczka 84: agent lokalny też chodzi przez Codex
            localNote = "potrzebny Codex CLI"
            return
        }
        var (st, note) = await CodexCLI.loginState(bin)
        // paczka 73: zalogowany, ale ostatni bieg nie mógł użyć narzędzi Task Hub: przez godzinę praca idzie do Claude'a
        if st == .ready, let b = codexBlockedUntil, Date() < b { st = .auth; note = "nie może używać narzędzi Task Hub (do \(ClaudeCLI.hhmm(b))), więc pracuje Claude" }
        if st != codexState { Log.write("Codex: \(note)") }
        codexState = st
        codexNote = note
        // paczka 84: agent lokalny (Ollama) sprawdzany razem z Codex
        let lo = await CodexCLI.ollamaState()
        if lo.ready != localReady { Log.write("Agent lokalny: \(lo.note)") }
        localReady = lo.ready
        localNote = lo.note
    }

    // koniec biegu w Task Hub; osobne zadanie, żeby zgłoszenie wyszło także po wyłączeniu mostka (anulowana pętla)
    private func finishRun(_ id: String, _ body: [String: Any]) async {
        let data = try? JSONSerialization.data(withJSONObject: body)
        let path = "/api/bridge/run/\(id)"
        let t = Task { @MainActor in _ = try? await self.requestRaw("PATCH", path, data: data) }
        await t.value
    }

    // szybkie zadanie z okienka „Nowe zadanie”
    // szybki pasek: tekst i pliki jak z głównego pola na kanwie (multipart „text” + „files”); wynik: nowe zadanie i jego adres
    func quickSend(_ text: String, files: [QuickFile]) async throws -> (id: String?, url: String?) {
        let boundary = "TaskHub-\(UUID().uuidString)"
        var d = Data()
        func part(_ head: String, _ body: Data) {
            d.append("--\(boundary)\r\n\(head)\r\n\r\n".data(using: .utf8)!)
            d.append(body)
            d.append("\r\n".data(using: .utf8)!)
        }
        part("Content-Disposition: form-data; name=\"text\"", text.data(using: .utf8) ?? Data())
        for f in files {
            let name = f.name.replacingOccurrences(of: "\"", with: "'").replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ")
            part("Content-Disposition: form-data; name=\"files\"; filename=\"\(name)\"\r\nContent-Type: \(f.mime)", f.data)
        }
        d.append("--\(boundary)--\r\n".data(using: .utf8)!)
        let (code, j) = try await requestRaw("POST", "/api/bridge/task", data: d, type: "multipart/form-data; boundary=\(boundary)", timeout: 90)
        guard code == 200 else { throw BridgeError.http(code, (j["error"] as? String) ?? "") }
        return (j["id"] as? String, j["url"] as? String)
    }

    // sprawdzenie połączenia z Ustawień: ile rzeczy czeka
    func check() async throws -> Int {
        let host = store.cfg.name.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
        let (code, j) = try await request("GET", "/api/bridge/work?host=\(host)&runner=claude&state=check&v=\(ClaudeCLI.bridgeVersion)")
        guard code == 200 else { throw BridgeError.http(code, (j["error"] as? String) ?? "") }
        return (j["pending"] as? Int) ?? 0
    }

    // ---------- zasady: próba Claude Code ----------
    // świeża próba po starcie, co 6 h i po zmianie wersji Claude Code; za stara wersja = mostek stoi
    private func ensureProbe(_ bin: String) async throws -> Probe {
        guard let text = await ClaudeCLI.version(bin), let v = CCVersion(text) else {
            throw PolicyError("Claude Code nie podał wersji (\(bin) --version). Sprawdź instalację: w Terminalu claude --version.")
        }
        guard v >= Policy.minVersion else {
            throw PolicyError("Zaktualizuj Claude Code: w Terminalu claude update (jest \(v), mostek potrzebuje co najmniej \(Policy.minVersion)).")
        }
        // serwery z folderów z narzędziami (Pirxey World) idą do próby tak jak do biegu, żeby ich narzędzia dostały reguły czytania i zapisu
        let tools = ToolFolders.enabled(store.cfg)
        let extra = ToolFolders.mcpServers(tools)
        let toolsKey = tools.map { $0.name + "@" + $0.folder }.joined(separator: ",")
        if let p = probe, p.bin == bin, p.version == v, p.tools == toolsKey, Date().timeIntervalSince(p.at) < probeEvery { return p }
        var plain = await ClaudeCLI.probe(bin, restricted: false, extra: extra)
        if let first = plain.initInfo, first.servers.contains(where: { $0.status == "pending" }) {
            // konektor jeszcze się łączył (np. Figma): chwila i druga próba; zostaje ta z większą liczbą połączonych serwerów i narzędzi,
            // bo konektor widziany dopiero w biegu nie ma reguły i strażnik go blokuje
            let names = first.servers.filter { $0.status == "pending" }.map { $0.name }.joined(separator: ", ")
            Log.write("próba Claude Code: konektory jeszcze się łączą (\(names)), za chwilę druga próba")
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            let again = await ClaudeCLI.probe(bin, restricted: false, extra: extra)
            if again.ok, let second = again.initInfo, (Bridge.connected(second), second.tools.count) > (Bridge.connected(first), first.tools.count) {
                plain = again
            }
        }
        guard plain.ok, let info = plain.initInfo else {
            if ClaudeCLI.isAuth(plain.text) { throw PolicyError("Claude Code wylogowany: \(plain.text)") }
            throw PolicyError("Próba Claude Code się nie udała: \(String(plain.text.prefix(300)))")
        }
        guard info.permissionMode == "dontAsk" else {
            throw PolicyError("\(Bridge.rejected) (próba: tryb \(info.permissionMode ?? "brak"))")
        }
        // --restricted tylko gdy nie chowa konektorów, które Claude Code ma bez niego
        var restricted = false
        if v >= Policy.restrictedFrom {
            let r = await ClaudeCLI.probe(bin, restricted: true, extra: extra)
            if r.ok, let ri = r.initInfo, ri.permissionMode == "dontAsk" {
                let want = Set(info.servers.filter { $0.status == "connected" }.map { $0.name })
                let got = Set(ri.servers.filter { $0.status == "connected" }.map { $0.name })
                restricted = want.isSubset(of: got)
            }
        }
        let flags = await ClaudeCLI.helpFlags(bin)
        let p = Probe(bin: bin, version: v, info: info, restricted: restricted, at: Date(), flags: flags, tools: toolsKey)
        probe = p
        let names = info.servers.map { "\($0.name) (\($0.status))" }.joined(separator: ", ")
        let conn = Policy.connectorTools(info)
        if !tools.isEmpty { Log.write("narzędzia z folderów: \(tools.map { $0.name }.joined(separator: ", "))") }
        Log.write("próba Claude Code \(v): \(info.tools.count) narzędzi; konektory: \(names.isEmpty ? "brak" : names); do odczytu \(conn.read.count), zablokowane \(conn.write.count); tryb ograniczony: \(restricted ? "tak" : "nie"); wysiłek: \(flags.contains("--effort") ? "tak" : "nie"), model zapasowy: \(flags.contains("--fallback-model") ? "tak" : "nie")")
        return p
    }

    static let rejected = "Claude Code nie przyjął zasad mostka"
    private static func connected(_ i: InitInfo) -> Int { i.servers.filter { $0.status == "connected" }.count }

    // błąd przed biegiem: stan, opis i termin kolejnej próby
    private func hold(_ s: State, _ msg: String, _ seconds: Double) -> Outcome {
        if state != s || detail != msg { Log.write("mostek czeka: \(msg)") }
        state = s
        detail = msg
        until = Date().addingTimeInterval(seconds)
        return s == .auth ? .auth : .error
    }

    // ---------- jeden bieg ----------
    // claim: bierze bieg z Task Hub (próba Claude Code, POST /api/bridge/run) i uruchamia go w tle; .done = bieg ruszył.
    // Wynik biegu zgłasza execute, gdy bieg się skończy (paczka 75: obok mogą trwać inne biegi)
    private func claim(_ kind: Kind) async -> Outcome {
        guard let bin = ClaudeCLI.find(store.cfg.claude) else {
            return hold(.error, "nie znaleziono Claude Code na tym Macu. Zainstaluj go i zaloguj się (w Terminalu: claude, potem /login) albo wskaż ścieżkę w Ustawieniach.", 10 * 60)
        }
        // zasady przed biegiem: bez udanej próby nie bierzemy biegu z Task Hub
        let pr: Probe
        do { pr = try await ensureProbe(bin) } catch {
            let msg = error.localizedDescription
            if ClaudeCLI.isAuth(msg) { claudeOut = true; return hold(.auth, "wylogowany", 5 * 60) }
            return hold(.error, msg, 10 * 60)
        }
        if Task.isCancelled { return .error }

        let res: (Int, [String: Any])
        var body: [String: Any] = ["bridge": store.cfg.name, "v": 2, "kind": kind.rawValue, "caps": ["send-result"], "par": par]
        if !avoid.isEmpty { body["avoid"] = Array(avoid.keys) }
        do { res = try await request("POST", "/api/bridge/run", body: body) } catch {
            state = .offline
            detail = error.localizedDescription
            return .error
        }
        let (code, j) = res
        if code == 409 {
            busyBy = ((j["run"] as? [String: Any])?["bridge"] as? String) ?? "inny komputer"
            return .busy
        }
        if code == 204 { return .nothing }   // nic gotowego do wysłania
        if code == 429 {
            // wszystkie modele potrzebne do czekającej pracy są w limicie (razem z zapasowymi): czekamy do najbliższego końca limitu
            let u = (j["until"] as? String).flatMap { ISO8601DateFormatter().date(from: $0) } ?? Date().addingTimeInterval(30 * 60)
            let msg = (j["error"] as? String) ?? "limit modeli"
            if state != .limit || detail != msg { Log.write("mostek czeka: \(msg)") }
            state = .limit
            detail = msg
            until = max(u, Date().addingTimeInterval(60))
            return .limit
        }
        if code == 422 {
            // serwer nie znalazł konektora: cofnął zatwierdzenie i napisał o tym w zadaniu
            Log.write("wysyłka odłożona: \((j["error"] as? String) ?? "brak konektora na tym Macu")")
            return .nothing
        }
        guard code == 200, let run = j["run"] as? [String: Any], let id = run["id"] as? String else {
            return hold(.error, "Task Hub nie dał biegu (HTTP \(code))", 60)
        }
        guard (j["kind"] as? String) == kind.rawValue else {
            await finishRun(id, ["outcome": "error", "note": "Serwer odpowiedział bez mostka v2 (brak kind=\(kind.rawValue)). Aplikacja 0.1.7 nie uruchomi biegu w starym trybie."])
            return hold(.error, "Task Hub nie obsługuje jeszcze mostka v2. Zaktualizuj serwer Task Hub.", 10 * 60)
        }
        let maxMin = (j["maxMinutes"] as? Int) ?? (kind == .send ? 10 : 45)
        let viaCodex = kind == .work && (j["runner"] as? String) == "codex"
        let who = viaCodex ? ((j["local"] as? Bool) == true ? "Lokalny" : "GPT") : "Claude"   // paczka 84
        let it = j["item"] as? [String: Any]   // paczka 75: pozycja kolejki tego biegu
        let title = ((j["step"] as? [String: Any])?["title"] as? String) ?? (it?["taskTitle"] as? String) ?? ""
        let app = ((j["target"] as? [String: Any])?["app"] as? String) ?? ""
        let git = kind == .send ? (j["git"] as? [String: Any]) : nil
        let label: String
        let modelText = (j["modelLabel"] as? String) ?? ""   // „Opus · wysoki” albo „limit Fable do 01:00, pracuję na Opusie”
        if kind == .work, it != nil { label = who + ": " + (title.isEmpty ? "praca" : title) + (modelText.isEmpty ? "" : " (\(modelText))") }
        else if kind == .work { label = who + " pracuje nad zadaniami" + (modelText.isEmpty ? "" : " (\(modelText))") }
        else if let g = git { label = (g["publish"] is String ? "Publikacja prototypu: " : "Commit: ") + (title.isEmpty ? "zatwierdzony szkic" : title) }
        else { label = "Wysyłka" + (app.isEmpty ? "" : " do \(app)") + (title.isEmpty ? "" : ": \(title)") }

        let sl = RunSlot(id: id, kind: kind, item: it?["key"] as? String, sig: it?["sig"] as? String, label: label)
        sl.detail = "start"
        slots.append(sl)
        state = .running
        slotsChanged()
        Log.write("▶ bieg \(id.prefix(8)) (\(kind.rawValue)\(slots.count > 1 ? ", razem \(slots.count)" : "")): \(label)")
        sl.task = Task { [weak self] in await self?.execute(sl, j: j, kind: kind, pr: pr, bin: bin, maxMin: maxMin, viaCodex: viaCodex, git: git) }
        return .done
    }

    // bieg w tle: praca albo wysyłka, potem zgłoszenie wyniku do Task Hub i zwolnienie miejsca
    private func execute(_ sl: RunSlot, j: [String: Any], kind: Kind, pr: Probe, bin: String, maxMin: Int, viaCodex: Bool, git: [String: Any]?) async {
        let id = sl.id
        let keep = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                if Task.isCancelled { break }
                await self?.touch(id, note: nil)
            }
        }
        let result: ProcessResult
        var sent: [String: Any]? = nil
        var left: String? = nil          // paczka 47: bieg oddał krok ostatnią linią „WYNIK: oddane | powód”
        var touched: Bool? = nil         // paczka 47: czy bieg wysyłki wywołał narzędzie zapisu w aplikacji docelowej (false = nic nie poszło)
        var limitUntil: Date? = nil
        let served = viaCodex || !((j["model"] as? String) ?? "").isEmpty   // model dobrał Task Hub (poziom kroku); bieg Codex zawsze od Task Hub
        if let g = git {
            if let job = GitJob(g) {
                let gs = GitSend()
                sl.gitSend = gs
                if sl.userStopped || sl.serverStopped { gs.cancel() }
                let r = await gs.run(job, folders: Policy.codeFolders(store.cfg.codeFolders))
                sl.gitSend = nil
                result = ProcessResult(ok: r.ok, text: r.text)
                if r.ok {
                    var s: [String: Any] = ["summary": r.text]
                    if let l = r.link { s["link"] = l }
                    sent = s
                }
            } else {
                result = ProcessResult(ok: false, text: "Task Hub podał niepełne dane commita (repo, gałąź, opis, pliki).")
            }
        } else if viaCodex {
            result = await runCodex(sl, j: j, maxMin: maxMin)
        } else {
            result = await runClaude(sl, j: j, probe: pr, bin: bin, maxMin: maxMin)
            if kind == .send {
                let servers = ((j["servers"] as? [Any]) ?? []).compactMap { $0 as? String }
                touched = Policy.touchedTarget(result.tools, servers: servers)
                if (j["result"] as? String) == "line", result.ok, let r = Policy.sendResult(result.text) {
                    switch r {
                    case .sent(let link, let summary):
                        var s: [String: Any] = ["summary": summary]
                        if let l = link { s["link"] = l }
                        sent = s
                    case .left(let reason):
                        left = reason
                    }
                }
                if touched == false { Log.write("  bieg wysyłki nie dotknął \(servers.joined(separator: ", ")): nic nie poszło") }
            }
        }
        keep.cancel()

        var outcome = Outcome.done
        var note = String(result.text.prefix(600))
        let userStopped = sl.userStopped, serverStopped = sl.serverStopped
        if sl.bridgeOff || Task.isCancelled {
            // mostek wyłączony albo przestawiony w trakcie: stanem zajmuje się stop()/start()
            outcome = .stopped
            note = "mostek wyłączony na tym Macu w trakcie biegu"
        } else if userStopped {
            outcome = .stopped
            state = .stopped
            until = Date().addingTimeInterval(stopHold)
            detail = "zatrzymany przez Ciebie"
            note = "zatrzymany przez właściciela na Macu"
        } else if serverStopped {
            // zatrzymany w Task Hub: tylko ten bieg; przerwę w pracy (po „Zatrzymaj” w dymku) liczy serwer, więc /api/bridge/work zgłasza brak pracy
            outcome = .stopped
            if state == .running || state == .idle { state = .idle }
            note = "zatrzymany w Task Hub"
        } else if result.ok {
            if !viaCodex { claudeOut = false }
            state = claudeOut ? .auth : .idle   // paczka 73: udany bieg GPT nie ukrywa, że Claude Code jest wylogowany
            until = nil
            runs += 1
            detail = ""
        } else if sl.planFailed || result.text.hasPrefix(Bridge.rejected) {
            // zasady się nie zbudowały albo Claude Code je zignorował: nie próbujemy co minutę, przed kolejnym biegiem nowa próba
            outcome = .error
            state = .error
            until = Date().addingTimeInterval(10 * 60)
            detail = String(note.prefix(160))
            probe = nil
        } else if ClaudeCLI.isLimit(result.text) {
            outcome = .limit
            limitUntil = ClaudeCLI.resetDate(result.text)
            if served {
                // model od Task Hub: serwer zapisze limit tego modelu i następny bieg dostanie zapasowy (albo 429, gdy nie ma czym pracować)
                state = .idle
                until = Date().addingTimeInterval(20)
                detail = "limit modelu, przechodzę na zapasowy"
            } else {
                state = .limit
                until = limitUntil ?? Date().addingTimeInterval(30 * 60)
                detail = "limit Claude"
            }
        } else if viaCodex && result.text.hasPrefix(CodexCLI.hubBlocked) {
            // paczka 73: Codex skończył turę bez żadnego udanego wywołania Task Hub (np. brak zgody na narzędzia): nic nie zrobił,
            // więc bieg to błąd (wiadomość wraca do kolejki), a na godzinę Task Hub kieruje pracę do Claude'a
            outcome = .error
            state = claudeOut ? .auth : .idle
            until = Date().addingTimeInterval(20)
            detail = claudeOut ? "wylogowany" : ""
            codexBlockedUntil = Date().addingTimeInterval(60 * 60)
            await refreshCodex(force: true)
        } else if viaCodex && (codexMissing || ClaudeCLI.isAuth(result.text)) {
            // Codex wylogowany albo zniknął: Claude działa dalej, więc mostek nie staje; puls zgłosi nowy stan i Task Hub odda pracę Claude'owi
            outcome = .error
            state = .idle
            until = Date().addingTimeInterval(20)
            detail = ""
            note = "Codex: " + (codexMissing ? "nie znaleziono Codex CLI na tym Macu" : "wylogowany (w Terminalu: codex login)") + ". Do tego czasu pracuje Claude."
            codexMissing = false
            await refreshCodex(force: true)
        } else if ClaudeCLI.isAuth(result.text) {
            claudeOut = true
            outcome = .auth
            state = .auth
            until = Date().addingTimeInterval(5 * 60)
            detail = "wylogowany"
        } else {
            outcome = .error
            state = .error
            until = Date().addingTimeInterval(60)
            detail = String(note.prefix(160))
        }
        if note.isEmpty { note = result.ok ? "zrobione" : "błąd bez komunikatu" }
        var body: [String: Any] = ["outcome": outcome.rawValue, "note": note]
        if outcome == .done, let s = sent { body["sent"] = s }
        if outcome == .done, sent == nil, let l = left { body["left"] = ["reason": l] }
        if let t = touched, outcome == .done || outcome == .error { body["touched"] = t }
        if outcome == .limit, let u = limitUntil { body["until"] = ISO8601DateFormatter().string(from: u) }
        await finishRun(id, body)
        if outcome == .done && kind == .work {
            if let k = sl.item { doneSig[k] = sl.sig ?? "" } else { lastWorkKey = pendingKey }
        }
        slots.removeAll { $0 === sl }
        slotsChanged()
        Log.write("\(outcome == .done ? "✓" : "✗") bieg \(id.prefix(8)) (\(kind.rawValue), \(outcome.rawValue)): \(note.prefix(200))")
        // miejsce się zwolniło: od razu sprawdź, czy coś czeka (gdy mostek jeszcze pracuje)
        if !sl.bridgeOff { wakeAsked = true; sleeper?.cancel() }
    }

    // postęp biegu: notatka przy biegu, w dzienniku z krótkim id, gdy biegów jest kilka
    private func stepNote(_ sl: RunSlot, _ step: String) {
        sl.detail = step
        if slots.count <= 1 { detail = step }
        Log.write("  · \(slots.count > 1 ? "[\(sl.id.prefix(4))] " : "")\(step)")
    }

    // bieg Codex (przełącznik GPT): ten sam prompt z Task Hub, token biegu w zmiennej środowiska, tylko konektor Task Hub
    private var codexMissing = false
    private var codexBlockedUntil: Date? = nil
    private func runCodex(_ sl: RunSlot, j: [String: Any], maxMin: Int) async -> ProcessResult {
        let id = sl.id
        guard let bin = CodexCLI.find(store.cfg.codex) else {
            codexMissing = true
            return ProcessResult(ok: false, text: "nie znaleziono Codex CLI")
        }
        guard let prompt = j["prompt"] as? String, !prompt.isEmpty, let mcp = j["mcp"] as? String else {
            sl.planFailed = true
            return ProcessResult(ok: false, text: "Task Hub nie podał promptu albo adresu konektora.")
        }
        let plan: CodexCLI.Plan
        do {
            plan = try CodexCLI.work(prompt: prompt, mcp: mcp, token: (j["token"] as? String) ?? "", model: ((j["model"] as? String) ?? "").trimmingCharacters(in: .whitespaces),
                                     effort: (j["effort"] as? String) ?? "", disabled: ((j["disabledTools"] as? [Any]) ?? []).compactMap { $0 as? String }, local: (j["local"] as? Bool) == true)
        } catch {
            sl.planFailed = true
            return ProcessResult(ok: false, text: error.localizedDescription)
        }
        if sl.userStopped || sl.serverStopped || sl.bridgeOff { return ProcessResult(ok: false, text: "zatrzymany przez Ciebie") }
        let bridge = self
        let runner = ProcessRunner(bin: bin, args: plan.args, cwd: Store.workDir.path, env: plan.env, maxSeconds: Double(maxMin * 60), codex: true)
        sl.runner = runner
        let result = await runner.run { step in
            Task { @MainActor in
                bridge.stepNote(sl, step)
                await bridge.touch(id, note: step)
            }
        }
        sl.runner = nil
        return result
    }

    // serwery z folderów z narzędziami dla biegu: tylko te, z którymi szła próba (inaczej ich narzędzia nie miałyby reguł)
    private func toolServers(_ p: Probe) -> [ToolFolders.Server] {
        ToolFolders.enabled(store.cfg).filter { s in p.tools.split(separator: ",").contains { $0 == Substring(s.name + "@" + s.folder) } }
    }

    // bieg Claude Code z zasadami z Policy; pliki biegu (token biegu, ustawienia) znikają zaraz po biegu
    private func runClaude(_ sl: RunSlot, j: [String: Any], probe pr: Probe, bin: String, maxMin: Int) async -> ProcessResult {
        let id = sl.id, kind = sl.kind
        guard let prompt = j["prompt"] as? String, !prompt.isEmpty, let mcp = j["mcp"] as? String else {
            sl.planFailed = true
            return ProcessResult(ok: false, text: "Task Hub nie podał promptu albo adresu konektora.")
        }
        let token = (j["token"] as? String) ?? ""   // token biegu; tokenu mostka nigdy nie dajemy Claude
        // model, wysiłek i zapasowy od Task Hub (dobór do poziomu kroku); bez nich model z Ustawień aplikacji (puste = domyślny Claude Code)
        let served = ((j["model"] as? String) ?? "").trimmingCharacters(in: .whitespaces)
        let model = Policy.ModelChoice(model: served.isEmpty ? store.cfg.model : served,
                                       effort: served.isEmpty ? "" : ((j["effort"] as? String) ?? ""),
                                       fallback: served.isEmpty ? "" : ((j["fallbackModel"] as? String) ?? ""))
        var use = pr
        let servers = ((j["servers"] as? [Any]) ?? []).compactMap { $0 as? String }
        if kind == .send {
            // konektor dodany po ostatniej próbie: jedna nowa próba, zanim uznamy, że go nie ma
            let known = Policy.knownServers(pr.info)
            if !servers.contains(where: { known.contains(Policy.norm($0)) }) {
                probe = nil
                if let fresh = try? await ensureProbe(bin) { use = fresh }
            }
        }
        let plan: RunPlan
        do {
            if kind == .work {
                plan = try Policy.work(runId: id, prompt: prompt, mcp: mcp, token: token, probe: use, folders: Policy.codeFolders(store.cfg.codeFolders),
                                       files: Policy.codeFolders(store.cfg.fileFolders, what: "folder na pliki"), tools: toolServers(use), model: model, bin: bin)
            } else {
                plan = try Policy.send(runId: id, prompt: prompt, mcp: mcp, token: token, servers: servers, probe: use, tools: toolServers(use), model: model,
                                       hub: (j["result"] as? String) != "line")
            }
        } catch {
            sl.planFailed = true
            return ProcessResult(ok: false, text: error.localizedDescription)
        }
        defer { Policy.remove(plan.files) }
        if sl.userStopped || sl.serverStopped || sl.bridgeOff { return ProcessResult(ok: false, text: "zatrzymany przez Ciebie") }
        let p = plan
        let bridge = self
        let runner = ProcessRunner(bin: bin, args: p.args, cwd: Store.workDir.path, env: p.env, maxSeconds: Double(maxMin * 60),
                                   onInit: { info in
            // jakim modelem naprawdę idzie bieg (po przełączeniu na zapasowy inny niż zamówiony): Task Hub pokaże „ostatnio: model · wysiłek”
            if !info.model.isEmpty { Task { @MainActor in await bridge.touch(id, note: nil, model: info.model) } }
            // konektor, którego próba nie widziała: bieg idzie dalej (strażnik blokuje jego narzędzia), a przed następnym biegiem nowa próba
            let fresh = Policy.unknownTools(info, p)
            if !fresh.isEmpty {
                let servers = Set(fresh.compactMap { Policy.split($0)?.server }).sorted().joined(separator: ", ")
                Task { @MainActor in
                    Log.write("  konektor doszedł po próbie (\(servers), narzędzi: \(fresh.count)): w tym biegu blokuje je strażnik, przed następnym nowa próba")
                    bridge.probe = nil
                }
            }
            return Policy.check(info, p)
        })
        sl.runner = runner
        let result = await runner.run { step in
            Task { @MainActor in
                bridge.stepNote(sl, step)
                await bridge.touch(id, note: step)
            }
        }
        sl.runner = nil
        if let i = result.initInfo {
            Log.write("  zasady: tryb \(i.permissionMode ?? "?"), narzędzia \(i.tools.count), konektory \(i.servers.count)\(use.restricted ? ", tryb ograniczony" : "")")
        }
        return result
    }
}
