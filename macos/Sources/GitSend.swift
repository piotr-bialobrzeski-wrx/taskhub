// Wysyłka do gita bez modelu: po zatwierdzeniu szkicu aplikacja sama robi commit dokładnie tych plików, z treścią szkicu
// jako opisem, i push, gdy szkic tego chce (nigdy --force). Repozytorium musi leżeć w jednym z folderów z kodem,
// a bieżąca gałąź musi się zgadzać ze szkicem. Haki gita są wyłączone, a repozytorium z ustawieniami, które uruchamiają
// programy albo kierują push gdzie indziej, odrzucamy: aplikacja działa poza piaskownicą biegów.
// Commit musi mieć dokładnie te zmiany, które Piotr zatwierdził (diff każdego pliku z podpisanego bloku zmian), a push
// wysyła tylko commity zrobione tu po zgodzie (lista w git-commits.json, poza piaskownicą biegów).
import Foundation

struct GitJob {
    var repo: String        // „owner/name”
    var branch: String
    var message: String
    var files: [String]     // ścieżki względem katalogu repozytorium
    var push: Bool
    var diffs: [String: String]   // zatwierdzony diff każdego pliku (git diff HEAD -- plik)
    var publish: String? = nil     // paczka 53: skrypt publikacji z repozytorium (np. scripts/prototype/publish.mjs), uruchamiany po pushu

    init?(_ j: [String: Any]) {
        guard let repo = j["repo"] as? String, let branch = j["branch"] as? String, let message = j["message"] as? String,
              let files = j["files"] as? [Any] else { return nil }
        self.repo = repo.trimmingCharacters(in: .whitespacesAndNewlines)
        self.branch = branch.trimmingCharacters(in: .whitespacesAndNewlines)
        self.message = message.trimmingCharacters(in: .whitespacesAndNewlines)
        self.files = files.compactMap { $0 as? String }
        self.push = (j["push"] as? Bool) ?? false
        self.diffs = (j["diffs"] as? [String: Any])?.compactMapValues { $0 as? String } ?? [:]
        if let p = (j["publish"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
            self.publish = p
            self.push = true   // publikacja zawsze z wypchniętej gałęzi (wdrożony kod == kod na origin)
        }
    }
}

struct GitResult {
    var ok: Bool
    var text: String        // podsumowanie („commit abc1234 na main”) albo powód błędu
    var link: String? = nil
}

@MainActor
final class GitSend {
    private var current: ProcessRunner? = nil
    private var cancelled = false
    private var critical = false   // commit już jest: sprawdzenie i ewentualne cofnięcie kończymy mimo „Zatrzymaj”

    func cancel() {
        cancelled = true
        if !critical { current?.kill("zatrzymany przez Ciebie") }
    }

    static var gitBin: String {
        ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"].first { FileManager.default.isExecutableFile(atPath: $0) } ?? "/usr/bin/git"
    }

    // git bez pytań o hasło, bez haków i bez fsmonitora; ścieżki dosłownie (bez wzorców i „magii” pathspec)
    private func git(_ dir: String, _ args: [String], seconds: Double = 60, maxText: Int = 2000) async -> ProcessResult {
        if cancelled && !critical { return ProcessResult(ok: false, text: "zatrzymany przez Ciebie") }
        var env = ClaudeCLI.env()
        env["GIT_TERMINAL_PROMPT"] = "0"
        env["GIT_ASKPASS"] = "/usr/bin/false"
        let all = ["-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "--literal-pathspecs", "--no-replace-objects"] + args
        let r = ProcessRunner(bin: GitSend.gitBin, args: all, cwd: dir, env: env, maxSeconds: seconds, stallSeconds: seconds, json: false, maxText: maxText)
        current = r
        let res = await r.run { _ in }
        current = nil
        return res
    }

    func run(_ job: GitJob, folders: [String]) async -> GitResult {
        let want = GitSend.repoKey(job.repo)
        guard want.contains("/") else { return GitResult(ok: false, text: "Szkic nie podaje repozytorium w postaci właściciel/nazwa (\(job.repo)).") }
        guard GitSend.validBranch(job.branch) else { return GitResult(ok: false, text: "Nieprawidłowa nazwa gałęzi w szkicu: \(job.branch)") }
        guard !job.message.isEmpty else { return GitResult(ok: false, text: "Szkic commita nie ma opisu.") }
        // paczka 83: szkic publikacji bez plików = publikacja gałęzi, której commity aplikacja już zrobiła (np. po samym „Zapisz commit”)
        guard !job.files.isEmpty || job.publish != nil else { return GitResult(ok: false, text: "Szkic commita nie ma listy plików.") }
        if let bad = job.files.first(where: { !GitSend.validFile($0) }) { return GitResult(ok: false, text: "Nieprawidłowa ścieżka pliku w szkicu: \(bad)") }
        if let f = job.files.first(where: { job.diffs[$0] == nil }) {
            return GitResult(ok: false, text: "Task Hub nie podał zatwierdzonego diffu pliku \(f), więc nie sprawdzę, co pójdzie do commita. Zaktualizuj serwer Task Hub i zatwierdź szkic ponownie.")
        }
        if let script = job.publish {
            guard GitSend.validScript(script) else { return GitResult(ok: false, text: "Skrypt publikacji w szkicu (\(script)) nie jest plikiem .mjs/.js w repozytorium.") }
            guard !GitSend.sharedBranches.contains(job.branch.lowercased()) else {
                return GitResult(ok: false, text: "Prototypu nie publikuję z gałęzi wspólnej \(job.branch). Pracuj na gałęzi prototypu (np. imie-nazwisko/prototype/nazwa).")
            }
        }
        guard !folders.isEmpty else { return GitResult(ok: false, text: "Na tym Macu nie ma folderów z kodem. Dodaj folder repozytorium w Ustawieniach aplikacji Task Hub i zatwierdź szkic ponownie.") }

        // folder: ten, którego origin wskazuje na repozytorium; awaryjnie folder o tej nazwie bez żadnego origin,
        // a potem jedyny folder, którego origin ma tę samą nazwę repozytorium u innego właściciela (agent pomylił
        // właściciela, np. „shiftwow/shiftwow-ui” zamiast „simpleroseinc/shiftwow-ui”; diffy i tak sprawdzamy niżej)
        let name = String(want.split(separator: "/").last ?? "")
        var folder: String? = nil
        var remote = ""
        var byName: String? = nil
        var sameName: [(String, String)] = []
        for f in folders {
            let r = await git(f, ["remote", "get-url", "origin"], seconds: 20)
            if cancelled { return GitResult(ok: false, text: "zatrzymany przez Ciebie") }
            if r.ok && GitSend.remoteMatches(r.text, want) { folder = f; remote = r.text; break }
            if !r.ok && byName == nil && (f as NSString).lastPathComponent.lowercased() == name { byName = f }
            if r.ok && GitSend.repoName(r.text) == name { sameName.append((f, r.text)) }
        }
        if folder == nil { folder = byName }
        if folder == nil && sameName.count == 1 {
            folder = sameName[0].0
            remote = sameName[0].1
            Log.write("git: szkic podaje \(job.repo), a origin w \(sameName[0].0) to \(GitSend.repoKey(sameName[0].1)); biorę ten folder (jedyny z tą nazwą)")
        }
        guard var dir = folder else {
            return GitResult(ok: false, text: "Nie znalazłem repozytorium \(job.repo) w folderach z kodem na tym Macu. Dodaj jego folder w Ustawieniach aplikacji Task Hub.")
        }
        // paczka 54: osobny katalog roboczy (git worktree) tego repozytorium z gałęzią szkicu, np. drugi prototyp obok pierwszego,
        // którego zmiany czekają na zgodę w głównym folderze; tylko w katalogu domowym
        let cur = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"], seconds: 20)
        if cur.ok && cur.text != job.branch, let wt = await worktree(dir, branch: job.branch) {
            Log.write("git: gałąź \(job.branch) jest w osobnym katalogu roboczym \(wt)")
            dir = wt
        }

        if let why = await repoProblem(dir) { return GitResult(ok: false, text: why) }
        let head = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"], seconds: 20)
        guard head.ok else { return GitResult(ok: false, text: "Nie odczytałem gałęzi w \(dir): \(head.text)") }
        guard head.text == job.branch else {
            return GitResult(ok: false, text: "W folderze \(dir) jest gałąź \(head.text), a szkic jest dla \(job.branch). Przełącz gałąź i zatwierdź szkic ponownie.")
        }
        // pliki, nie foldery: folder wciągnąłby do commita pliki, których Piotr nie widział
        for f in job.files {
            let t = (try? FileManager.default.attributesOfItem(atPath: dir + "/" + f))?[.type] as? FileAttributeType
            if t == .typeDirectory {
                return GitResult(ok: false, text: "„\(f)” w bloku zmian to folder, a commit obejmuje tylko pliki z bloku zmian. Popraw blok zmian i zatwierdź szkic ponownie.")
            }
        }
        // paczka 82: publikacja wymaga czystego katalogu (skrypt odmawia, gdy coś zostało), więc zmiany spoza bloku zmian
        // zatrzymują wysyłkę jeszcze przed commitem; inaczej commit i push wychodzą, a publikacja pada na „Working tree is not clean”
        if job.publish != nil {
            let all = await git(dir, ["status", "--porcelain", "-z", "--untracked-files=all"], seconds: 60, maxText: 4_000_000)
            guard all.ok else { return GitResult(ok: false, text: "Nie odczytałem stanu plików w \(dir): \(all.text)") }
            let extra = GitSend.changedPaths(all.text).filter { !job.files.contains($0) }
            if !extra.isEmpty {
                let list = extra.prefix(8).joined(separator: ", ") + (extra.count > 8 ? " i \(extra.count - 8) innych" : "")
                return GitResult(ok: false, text: "blok zmian pomija pliki zmienione w prototypie: \(list). Publikacja potrzebuje ich w commicie, więc nic nie zacommitowałem. Napisz w rozmowie kroku, żeby Claude dopisał je do bloku zmian, i zatwierdź szkic ponownie.")
            }
        }
        let start = await git(dir, ["rev-parse", "--verify", "-q", "HEAD"], seconds: 20)
        guard start.ok, !start.text.isEmpty else {
            return GitResult(ok: false, text: "Repozytorium w \(dir) nie ma jeszcze żadnego commita (albo nie odczytałem HEAD). Pierwszy commit zrób sam.")
        }
        var made = GitSend.loadMade()
        var sha = ""
        var resumed = false
        // commit z poprzedniej zgody (wtedy nie udał się push): HEAD zrobiony tutaj, z tymi samymi plikami i diffami, a na dysku nic nowego
        if job.files.isEmpty {
            // tylko push i publikacja: na dysku nic nowego (sprawdzone wyżej), a push przepuści tylko commity zrobione tu po zgodzie
            sha = start.text
            resumed = true
        } else if made.contains(start.text) {
            let st = await git(dir, ["status", "--porcelain", "-z", "--untracked-files=all", "--"] + job.files, seconds: 60, maxText: 4_000_000)
            var same = false
            if st.ok && st.text.isEmpty { same = await commitProblem(dir, job, start.text) == nil }
            if same {
                let msg = await git(dir, ["log", "-1", "--format=%B", start.text, "--"], seconds: 20, maxText: 100_000)
                guard msg.ok, GitSend.sameText(msg.text, job.message) else {
                    return GitResult(ok: false, text: "Te zmiany są już w commicie \(start.text.prefix(7)) na \(job.branch), ale z innym opisem niż w szkicu. Wypchnij go sam albo popraw opis szkicu i zatwierdź ponownie.")
                }
                sha = start.text
                resumed = true
            }
        }
        if !resumed {
            let add = await git(dir, ["add", "--"] + job.files)
            guard add.ok else { return GitResult(ok: false, text: "git add się nie udał: \(add.text)") }
            // to, co jest w indeksie, ma być dokładnie zatwierdzonym diffem; inaczej nic nie commitujemy
            for f in job.files {
                if let why = await diffProblem(dir, f, job.diffs[f] ?? "", ["diff", "--cached"] + GitSend.diffFlags + ["--", f]) {
                    _ = await git(dir, ["reset", "-q", "--"] + job.files, seconds: 30)
                    return GitResult(ok: false, text: why + " Nic nie zacommitowałem; sprawdź zmiany i zatwierdź szkic ponownie.")
                }
            }
            let commit = await git(dir, ["commit", "-m", job.message, "--"] + job.files)
            guard commit.ok else { return GitResult(ok: false, text: "git commit się nie udał: \(commit.text)") }
            critical = true
            defer { critical = false }
            let rev = await git(dir, ["rev-parse", "--verify", "-q", "HEAD"], seconds: 20)
            guard rev.ok, !rev.text.isEmpty, rev.text != start.text else { return GitResult(ok: false, text: "Nie odczytałem nowego commita w \(dir): \(rev.text)") }
            sha = rev.text
            // jeszcze raz na gotowym commicie: git commit z listą plików bierze je z dysku, który mógł się zmienić po porównaniu
            if let why = await commitProblem(dir, job, sha) {
                let back = await git(dir, ["update-ref", "-m", "task-hub: commit niezgodny ze szkicem", "refs/heads/" + job.branch, start.text, sha], seconds: 20)
                let what = back.ok ? "cofnąłem (zmiany zostały na dysku)" : "został na tym Macu; cofnij go: git reset --soft HEAD~1"
                return GitResult(ok: false, text: "\(why) Commit \(sha.prefix(7)) \(what). Sprawdź zmiany i zatwierdź szkic ponownie.")
            }
            made.append(sha)
            GitSend.saveMade(made)
        }
        let short = String(sha.prefix(7))
        var summary = "commit \(short) na \(job.branch)" + (job.files.isEmpty ? " (zapisany wcześniej)" : resumed ? " (zrobiony przy poprzedniej zgodzie)" : "")
        if job.push {
            if let why = await rangeProblem(dir, job.branch, sha, made) {
                return GitResult(ok: false, text: "\(summary) jest na tym Macu, ale go nie wypchnąłem: \(why)")
            }
            // dokładnie ten commit (nie to, na co gałąź wskaże za chwilę)
            let p = await git(dir, ["-c", "push.recurseSubmodules=no", "push", "origin", sha + ":refs/heads/" + job.branch], seconds: 180)
            guard p.ok else { return GitResult(ok: false, text: "\(summary) jest zrobiony na tym Macu, ale push się nie udał: \(p.text)") }
            summary += ", wypchnięty do origin"
        }
        if let script = job.publish {
            return await publish(dir, job: job, script: script, summary: summary, remote: remote, sha: sha)
        }
        Log.write("git: \(summary) (\(dir))")
        return GitResult(ok: true, text: summary, link: GitSend.githubLink(remote, sha))
    }

    // ---------- paczka 53: publikacja prototypu po pushu ----------
    // Skrypt z repozytorium (np. scripts/prototype/publish.mjs z procedury /prototype-publish w shiftwow-ui) robi build i wdrożenie
    // (Cloudflare Pages) z kluczy w .env repozytorium. Uruchamiamy tylko plik, który jest w gicie i nie ma zmian na dysku (agent nie mógł go
    // podmienić przed zgodą). Potem adresy trafiają do PROTOTYPE.md (gdy ten plik jest i nie ma w nim innych zmian), osobnym commitem z pushem.
    static let sharedBranches: Set<String> = ["main", "master", "develop", "dev", "prototypes", "staging", "qa", "production"]

    // ścieżki z `git status --porcelain -z`: „XY ścieżka”, a przy zmianie nazwy (R/C) po niej jeszcze stara ścieżka
    static func changedPaths(_ out: String) -> [String] {
        var paths: [String] = []
        var skip = false
        for e in out.split(separator: "\0", omittingEmptySubsequences: true) {
            if skip { skip = false; continue }
            guard e.count > 3 else { continue }
            let xy = e.prefix(2)
            paths.append(String(e.dropFirst(3)))
            if xy.contains("R") || xy.contains("C") { skip = true }
        }
        return paths
    }

    static func validScript(_ s: String) -> Bool {
        validFile(s) && [".mjs", ".js", ".cjs"].contains(where: { s.lowercased().hasSuffix($0) })
    }

    // node z PATH aplikacji albo z menedżerów wersji (nvm, volta, fnm, asdf), najnowszy
    static func nodeBin() -> String? {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        var dirs = [home + "/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", home + "/.volta/bin", home + "/.asdf/shims", "/usr/bin"]
        for root in [home + "/.nvm/versions/node", home + "/.local/share/fnm/node-versions", home + "/Library/Application Support/fnm/node-versions"] {
            let vs = ((try? fm.contentsOfDirectory(atPath: root)) ?? []).sorted { $0.compare($1, options: .numeric) == .orderedDescending }
            for v in vs { dirs.append(root + "/" + v + "/bin"); dirs.append(root + "/" + v + "/installation/bin") }
        }
        return dirs.map { $0 + "/node" }.first { fm.isExecutableFile(atPath: $0) }
    }

    // adresy z wyjścia skryptu: „Prototyp: https://…” i „Lista: https://…”; bez nich pierwszy adres https
    static func publishUrls(_ out: String) -> (proto: String?, list: String?) {
        let plain = out.replacingOccurrences(of: "\u{1B}\\[[0-9;]*m", with: "", options: .regularExpression)
        func url(_ s: Substring) -> String? {
            guard let r = s.range(of: "https?://[^\\s'\"<>)]+", options: .regularExpression) else { return nil }
            return String(s[r])
        }
        var proto: String? = nil, list: String? = nil, first: String? = nil
        for line in plain.split(whereSeparator: \.isNewline) {
            guard let u = url(line) else { continue }
            if first == nil { first = u }
            let l = line.lowercased()
            if l.contains("lista") || l.contains("list:") { list = u }
            else if l.contains("prototyp") || l.contains("prototype") { proto = u }
        }
        return (proto ?? (first != list ? first : nil), list)
    }

    private func publish(_ dir: String, job: GitJob, script: String, summary: String, remote: String, sha: String) async -> GitResult {
        var summary = summary
        let tracked = await git(dir, ["ls-files", "--error-unmatch", "--", script], seconds: 20)
        let st = await git(dir, ["status", "--porcelain", "--", script], seconds: 20)
        guard tracked.ok, st.ok, st.text.isEmpty else {
            return GitResult(ok: false, text: "\(summary), ale prototypu nie opublikowałem: skrypt \(script) nie jest w repozytorium albo ma zmiany na dysku. Sprawdź go i zatwierdź szkic ponownie.")
        }
        guard let node = GitSend.nodeBin() else {
            return GitResult(ok: false, text: "\(summary), ale prototypu nie opublikowałem: na tym Macu nie znalazłem programu node. Zainstaluj Node.js i zatwierdź szkic ponownie.")
        }
        if cancelled { return GitResult(ok: false, text: "\(summary); publikację zatrzymałeś") }
        var env = ClaudeCLI.env()
        env["PATH"] = ((node as NSString).deletingLastPathComponent) + ":" + (env["PATH"] ?? "/usr/bin:/bin")
        env["CI"] = "1"   // bez pytań narzędzi (wrangler, npx)
        Log.write("git: publikacja prototypu \(script) w \(dir)")
        let r = ProcessRunner(bin: node, args: [script], cwd: dir, env: env, maxSeconds: 20 * 60, stallSeconds: 10 * 60, json: false, maxText: 20_000)
        current = r
        let res = await r.run { _ in }
        current = nil
        guard res.ok else {
            return GitResult(ok: false, text: "\(summary), ale skrypt publikacji się nie udał: \(String(res.text.suffix(600)))")
        }
        let urls = GitSend.publishUrls(res.text)
        guard let proto = urls.proto else {
            return GitResult(ok: false, text: "\(summary), skrypt publikacji skończył się bez błędu, ale nie podał adresu prototypu: \(String(res.text.suffix(400)))")
        }
        summary += ", prototyp opublikowany: \(proto)" + (urls.list.map { " (lista: \($0))" } ?? "")
        // adresy w PROTOTYPE.md: osobny commit i push (procedura kończy się czystą, wypchniętą gałęzią)
        let doc = "PROTOTYPE.md"
        let path = dir + "/" + doc
        if FileManager.default.fileExists(atPath: path) {
            let clean = await git(dir, ["status", "--porcelain", "--", doc], seconds: 20)
            if clean.ok && clean.text.isEmpty, var text = try? String(contentsOfFile: path, encoding: .utf8) {
                let name = text.range(of: "\\*\\*Nazwa:\\*\\*\\s*(.+)", options: .regularExpression).map { String(text[$0]).replacingOccurrences(of: "**Nazwa:**", with: "").trimmingCharacters(in: .whitespaces) }
                    ?? String(job.branch.split(separator: "/").last ?? "prototyp")
                let day = ISO8601DateFormatter.string(from: Date(), timeZone: TimeZone(identifier: "Europe/Warsaw") ?? .current, formatOptions: [.withFullDate])
                if !text.hasSuffix("\n") { text += "\n" }
                text += "\n## Publikacja\n\n- \(day): opublikowano na Cloudflare: \(proto)\n" + (urls.list.map { "- Lista: \($0)\n" } ?? "")
                do { try text.write(toFile: path, atomically: true, encoding: .utf8) } catch {
                    return GitResult(ok: true, text: summary + "; adresów nie dopisałem do \(doc): \(error.localizedDescription)", link: proto)
                }
                var c = await git(dir, ["add", "--", doc])
                if c.ok { c = await git(dir, ["commit", "-m", "docs: \(name) published URLs", "--", doc]) }
                var rev = c
                if c.ok { rev = await git(dir, ["rev-parse", "--verify", "-q", "HEAD"], seconds: 20) }
                if c.ok, rev.ok, !rev.text.isEmpty {
                    var made = GitSend.loadMade()
                    made.append(rev.text)
                    GitSend.saveMade(made)
                    let range = await rangeProblem(dir, job.branch, rev.text, made)
                    if range == nil {
                        let p = await git(dir, ["-c", "push.recurseSubmodules=no", "push", "origin", rev.text + ":refs/heads/" + job.branch], seconds: 180)
                        summary += p.ok ? "; adresy dopisane do \(doc) i wypchnięte" : "; adresy dopisane do \(doc), ale push się nie udał: \(p.text)"
                    } else {
                        summary += "; adresy dopisane do \(doc) (commit na Macu, bez pusha)"
                    }
                } else {
                    summary += "; adresów nie zacommitowałem w \(doc): \(c.ok ? rev.text : c.text)"
                }
            } else {
                summary += "; \(doc) ma niezapisane zmiany, więc adresów do niego nie dopisałem"
            }
        }
        Log.write("git: \(summary) (\(dir))")
        return GitResult(ok: true, text: summary, link: proto)
    }

    static let diffFlags = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"]

    // katalog roboczy (git worktree list) z tą gałęzią, w katalogu domowym; nil = nie ma
    private func worktree(_ dir: String, branch: String) async -> String? {
        let r = await git(dir, ["worktree", "list", "--porcelain"], seconds: 20, maxText: 200_000)
        guard r.ok else { return nil }
        return GitSend.worktreePath(r.text, branch: branch, home: FileManager.default.homeDirectoryForCurrentUser.path)
    }

    static func worktreePath(_ list: String, branch: String, home: String) -> String? {
        var path: String? = nil
        for line in list.components(separatedBy: "\n") {
            if line.hasPrefix("worktree ") { path = String(line.dropFirst(9)) }
            else if line == "branch refs/heads/" + branch, let p = path {
                let h = home.hasSuffix("/") ? home : home + "/"
                return p.hasPrefix(h) && !p.contains("/../") ? p : nil
            }
            else if line.isEmpty { path = nil }
        }
        return nil
    }

    // diff pliku z gita (bez zewnętrznych programów) ma te same zmiany co zatwierdzony; nil = zgadza się
    private func diffProblem(_ dir: String, _ f: String, _ approved: String, _ args: [String]) async -> String? {
        let r = await git(dir, args, seconds: 60, maxText: 50_000_000)
        guard r.ok else { return "Nie odczytałem zmian pliku \(f): \(r.text)" }
        guard let got = GitSend.hunks(r.text), let want = GitSend.hunks(approved) else {
            return "Plik \(f) jest binarny, a takiej zmiany aplikacja nie porówna z zatwierdzonym szkicem. Ten commit zrób sam."
        }
        return got == want ? nil : "Plik \(f) różni się od zmian, które zatwierdziłeś (zmienił się po zapisaniu bloku zmian albo diff w szkicu nie jest pełnym wynikiem git diff)."
    }

    // commit zmienia dokładnie pliki ze szkicu i dokładnie tak, jak zatwierdzono (porównanie z rodzicem); nil = zgadza się
    private func commitProblem(_ dir: String, _ job: GitJob, _ sha: String) async -> String? {
        let names = await git(dir, ["diff", "--name-only", "-z", "--no-renames", sha + "~1", sha, "--"], seconds: 60, maxText: 4_000_000)
        guard names.ok else { return "Nie odczytałem plików commita \(sha.prefix(7)): \(names.text)" }
        let got = Set(names.text.components(separatedBy: "\0").filter { !$0.isEmpty })
        guard got == Set(job.files) else { return "Commit \(sha.prefix(7)) zmienia inne pliki niż blok zmian w szkicu." }
        for f in job.files {
            if let why = await diffProblem(dir, f, job.diffs[f] ?? "", ["diff"] + GitSend.diffFlags + [sha + "~1", sha, "--", f]) { return why }
        }
        return nil
    }

    // push wysyła tylko commity zrobione tutaj po zgodzie: wszystko, czego gałąź na origin jeszcze nie ma (gałęzi nie ma: żadna gałąź
    // na origin), musi być na liście. Stan origin z ls-remote, nie z refs/remotes (te bieg w repozytorium mógł zmienić); nil = można
    private func rangeProblem(_ dir: String, _ branch: String, _ sha: String, _ made: [String]) async -> String? {
        let ls = await git(dir, ["ls-remote", "--heads", "origin"], seconds: 60, maxText: 4_000_000)
        guard ls.ok else { return "nie odczytałem gałęzi na origin: \(ls.text)" }
        var tips: [String] = []
        var mine: String? = nil
        for line in ls.text.components(separatedBy: "\n") {
            let parts = line.split(separator: "\t", maxSplits: 1).map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            guard parts.count == 2, parts[0].range(of: "^[0-9a-f]{40,64}$", options: .regularExpression) != nil else { continue }
            tips.append(parts[0])
            if parts[1] == "refs/heads/" + branch { mine = parts[0] }
        }
        let not = mine.map { [$0] } ?? tips
        let list = await git(dir, ["rev-list", "--ignore-missing", sha, "--not"] + not + ["--"], seconds: 60, maxText: 4_000_000)
        guard list.ok else { return "nie policzyłem commitów do wypchnięcia: \(list.text)" }
        let todo = list.text.components(separatedBy: "\n").filter { !$0.isEmpty }
        if let bad = todo.first(where: { !made.contains($0) }) {
            return "na gałęzi \(branch) jest commit \(bad.prefix(7)), którego origin nie ma, a nie zrobiła go ta aplikacja po Twojej zgodzie. Wypchnij go sam albo usuń z gałęzi i zatwierdź szkic ponownie."
        }
        return nil
    }

    // linie zmian z wyniku git diff: tryby plików i wszystko od „@@” (bez nagłówków diff --git, index, ---, +++ i bez opisu po „@@ … @@”),
    // bez końcowych spacji i pustych linii (wklejony diff je gubi); nil = plik binarny
    static func hunks(_ diff: String) -> [String]? {
        var out: [String] = []
        var inHunk = false
        for raw in diff.components(separatedBy: "\n") {
            var l = raw
            if l.hasSuffix("\r") { l.removeLast() }
            if l.hasPrefix("diff --git ") { inHunk = false; continue }
            if l.hasPrefix("Binary files ") || l.hasPrefix("GIT binary patch") { return nil }
            if l.hasPrefix("@@") {
                if let r = l.range(of: " @@", range: l.index(l.startIndex, offsetBy: 2)..<l.endIndex) { l = String(l[..<r.upperBound]) }
                inHunk = true
                out.append(l)
                continue
            }
            if !inHunk {
                if ["old mode ", "new mode ", "new file mode ", "deleted file mode "].contains(where: { l.hasPrefix($0) }) { out.append(l) }
                continue
            }
            while let c = l.last, c == " " || c == "\t" { l.removeLast() }
            if !l.isEmpty { out.append(l) }
        }
        return out
    }

    // opis commita po git commit -m (bez końcowych spacji, pustych linii na końcu) porównany z treścią szkicu
    static func sameText(_ a: String, _ b: String) -> Bool {
        a.split(whereSeparator: { $0.isWhitespace }) == b.split(whereSeparator: { $0.isWhitespace })
    }

    // commity zrobione tutaj po zgodzie (ostatnie 500); plik poza piaskownicą biegów i poza work/
    static var madeFile: URL { Store.dir.appendingPathComponent("git-commits.json") }

    static func loadMade() -> [String] {
        guard let d = try? Data(contentsOf: madeFile), let a = (try? JSONSerialization.jsonObject(with: d)) as? [String] else { return [] }
        return a
    }

    static func saveMade(_ list: [String]) {
        try? FileManager.default.createDirectory(at: Store.dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard let d = try? JSONSerialization.data(withJSONObject: Array(list.suffix(500))) else { return }
        try? d.write(to: madeFile, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: madeFile.path)
    }

    // folder to główny katalog repozytorium (nie podfolder, nie core.worktree gdzie indziej), bez groźnych ustawień lokalnych
    private func repoProblem(_ dir: String) async -> String? {
        let top = await git(dir, ["rev-parse", "--show-toplevel"], seconds: 20)
        guard top.ok else { return "Nie odczytałem repozytorium w \(dir): \(top.text)" }
        if GitSend.resolved(top.text) != GitSend.resolved(dir) {
            return "Folder \(dir) nie jest głównym folderem repozytorium (\(top.text)). Dodaj w Ustawieniach aplikacji Task Hub główny folder repozytorium i zatwierdź szkic ponownie."
        }
        if FileManager.default.fileExists(atPath: dir + "/.git/commondir") {
            return "W \(dir)/.git jest plik commondir, którego zwykłe repozytorium nie ma. Sprawdź repozytorium i zatwierdź szkic ponownie."
        }
        var scoped = true
        var list = await git(dir, ["config", "--list", "--show-scope"], seconds: 20, maxText: 4_000_000)
        if !list.ok && !cancelled {   // git starszy niż 2.26: same ustawienia repozytorium
            scoped = false
            list = await git(dir, ["config", "--local", "--list"], seconds: 20, maxText: 4_000_000)
        }
        guard list.ok else { return "Nie odczytałem ustawień gita w \(dir): \(list.text)" }
        for line in list.text.split(separator: "\n") {
            var entry = String(line)
            if scoped {
                guard let tab = entry.firstIndex(of: "\t") else { continue }
                let scope = String(entry[..<tab])
                guard scope == "local" || scope == "worktree" else { continue }
                entry = String(entry[entry.index(after: tab)...])
            }
            let kv = entry.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let key = kv.isEmpty ? "" : String(kv[0])
            let value = kv.count > 1 ? String(kv[1]) : ""
            if GitSend.riskyKey(key, value) {
                return "Repozytorium \(dir) ma w ustawieniach (.git/config) \(key), które przy commicie albo pushu może uruchomić program albo wysłać kod gdzie indziej. Sprawdź je poleceniem git config --local --list, usuń, jeśli go nie dodałeś, i zatwierdź szkic ponownie."
            }
        }
        return nil
    }

    // klucze z ustawień repozytorium, których add, commit i push używają do uruchamiania programów albo wyboru serwera
    static func riskyKey(_ key: String, _ value: String) -> Bool {
        let parts = key.lowercased().split(separator: ".", omittingEmptySubsequences: false).map { String($0) }
        guard parts.count >= 2 else { return false }
        let section = parts[0], name = parts[parts.count - 1]
        switch section {
        case "include", "includeif", "url", "protocol", "trace2": return true
        case "filter": return !knownFilter(value)
        case "credential": return name == "helper" && !value.isEmpty
        case "gpg": return name == "program" || name == "defaultkeycommand"
        case "core": return ["sshcommand", "gitproxy", "askpass", "alternaterefscommand"].contains(name)
        case "remote": return ["receivepack", "uploadpack", "pushurl", "proxy", "vcs"].contains(name)
        case "http": return ["proxy", "sslverify", "sslcainfo", "sslcapath", "sslcert", "sslkey", "extraheader", "cookiefile", "curloptresolve"].contains(name)
        default: return false
        }
    }

    // filtry git-lfs i git-crypt (z PATH albo ze zwykłych katalogów programów) są w porządku, inne odrzucamy
    static func knownFilter(_ value: String) -> Bool {
        let v = value.trimmingCharacters(in: .whitespaces)
        if v == "true" || v == "false" { return true }
        var first = String(v.split(separator: " ").first ?? "")
        first = first.trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
        let name = (first as NSString).lastPathComponent
        guard name == "git-lfs" || name == "git-crypt" else { return false }
        let dir = (first as NSString).deletingLastPathComponent
        return dir.isEmpty || ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin"].contains(dir)
    }

    // ścieżka bez dowiązań, do porównań (dysk Maca zwykle nie rozróżnia wielkości liter)
    static func resolved(_ p: String) -> String {
        URL(fileURLWithPath: p.trimmingCharacters(in: .whitespacesAndNewlines)).resolvingSymlinksInPath().standardizedFileURL.path.lowercased()
    }

    // „https://github.com/Owner/Name.git” → „owner/name”
    static func repoKey(_ s: String) -> String {
        var k = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        while k.hasSuffix("/") { k.removeLast() }
        if k.hasSuffix(".git") { k.removeLast(4) }
        while k.hasPrefix("/") { k.removeFirst() }
        return k
    }

    // sama nazwa repozytorium z adresu origin (git@github.com:wlasciciel/nazwa.git → nazwa)
    static func repoName(_ url: String) -> String {
        let k = repoKey(url)
        return String(k.split(whereSeparator: { $0 == "/" || $0 == ":" }).last ?? "")
    }

    static func remoteMatches(_ url: String, _ want: String) -> Bool {
        let u = repoKey(url)
        return !want.isEmpty && (u == want || u.hasSuffix("/" + want) || u.hasSuffix(":" + want))
    }

    static func validBranch(_ b: String) -> Bool {
        guard !b.isEmpty, !b.hasPrefix("-"), !b.contains(".."), !b.hasSuffix("/"), !b.hasSuffix(".lock") else { return false }
        return b.range(of: "^[A-Za-z0-9._/-]+$", options: .regularExpression) != nil
    }

    // ścieżka względna, bez „..”, bez „-” i „:” na początku (opcje gita, magia pathspec)
    static func validFile(_ f: String) -> Bool {
        guard !f.isEmpty, !f.hasPrefix("/"), !f.hasPrefix("-"), !f.hasPrefix(":"), !f.contains("\n"), !f.contains("\r"), !f.contains("\0") else { return false }
        return !f.split(separator: "/").contains("..")
    }

    // link do commita tylko dla github.com (adres bez loginu i tokenu)
    static func githubLink(_ remote: String, _ sha: String) -> String? {
        guard !sha.isEmpty else { return nil }
        var r = remote.trimmingCharacters(in: .whitespacesAndNewlines)
        while r.hasSuffix("/") { r.removeLast() }
        if r.lowercased().hasSuffix(".git") { r.removeLast(4) }
        for p in ["https://github.com/", "ssh://git@github.com/", "git@github.com:"] where r.lowercased().hasPrefix(p) {
            let path = String(r.dropFirst(p.count))
            let parts = path.split(separator: "/")
            guard parts.count == 2, path.range(of: "^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$", options: .regularExpression) != nil else { return nil }
            return "https://github.com/\(path)/commit/\(sha)"
        }
        return nil
    }
}
