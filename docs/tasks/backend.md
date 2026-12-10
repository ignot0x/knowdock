# Auftrag: Agent `backend`

Du bist einer von drei parallelen Agents (Koordinator + `gfx` + `app`). Lies zuerst `CLAUDE.md` und `docs/API.md`. Du bearbeitest NUR `server/**`. Keine git-Commits.

Baue den Rust-Server in `server/` (Crate-Name `knowdock`, Binary `knowdock`) exakt nach `docs/API.md`:
- axum (aktuelle Version), tokio, rusqlite mit `bundled` (FTS5 aktiv), serde, uuid v7, argon2, rust-embed (Ordner `../web/dist`, Feature so, dass ein fehlendes dist beim `cargo build` nicht scheitert – z.B. leeren Ordner per build.rs anlegen), tower-http (compression nur für API-JSON; statische Dateien werden vorkomprimiert ausgeliefert), zip für Export, tracing.
- SQLite: WAL-Modus, `synchronous=NORMAL`, Migrationen beim Start, ein Writer-Connection hinter Mutex + kleiner Read-Pool (oder `spawn_blocking`) – blockiere nie den async-Runtime.
- Fractional Indexing für `sortKey` (Base62) selbst implementieren + Unit-Tests.
- Wikilink-Parser (`[[Titel]]`, `[[Titel|Alias]]`, ignoriere Code-Spans/Codeblöcke) + Link-Auflösung inkl. später auflösbarer Links.
- FTS5-Tabelle mit Triggern oder manuell synchron; Suche mit Präfix-Matching, robust gegen Sonderzeichen in der Query (escapen!).
- SSE `/api/events` via tokio broadcast.
- Login-Rate-Limit in-memory pro IP.
- Konfiguration über env (siehe API.md). Lokal Default-Datenordner `./data`, wenn `/data` nicht existiert.
- Integrationstests (`server/tests/`) mit echtem Router gegen temporäre DB: Auth an/aus, CRUD, 409-Konflikt, Move inkl. Zyklus-Ablehnung, Soft-Delete/Restore/Purge, Suche, Backlinks, Asset-Upload, Export-ZIP-Struktur.
- Release-Profil: `lto = true`, `codegen-units = 1`, `opt-level = 3`, `strip = true`, `panic = "abort"`.
- Muss mit `x86_64-unknown-linux-musl` (Alpine) bauen – keine Abhängigkeiten auf OpenSSL/System-Libs.

Fertig, wenn `cargo test` und `cargo clippy -- -D warnings` grün sind und `cargo run` auf :8080 läuft. Melde am Ende kurz: Struktur, Abweichungen vom Vertrag (sollte keine geben – bei Unklarheiten lieber fragen), offene Punkte.
