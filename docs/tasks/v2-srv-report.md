# Abschlussbericht v2 – Agent `srv` (Server)

Stand: Umsetzung abgeschlossen, `cargo test` (85 Tests) und `cargo clippy --all-targets -- -D warnings` sind grün.
Bearbeitet wurde ausschließlich `server/**` (plus dieser Bericht und die eine Zeile in `docs/API.md` zu
`Cache-Control`). Keine git-Commits.

## 1. Erledigt

### Migration v2 (`src/db.rs`, Migration #3)
- Neue Tabellen: `users`, `sessions` (neu: `token_hash`, `user_id`; alte Single-User-Sessions werden verworfen),
  `invites`, `password_resets`, `totp_backup_codes`, `shares(page_id, user_id, role)`, `api_tokens`,
  zusätzlich `login_tickets` (siehe Abweichungen).
- `pages.owner_id`, `pages.updated_by`, `assets.owner_id` (inkl. Index `idx_pages_owner`).
- Bestehende v1-Daten (Seiten/Assets ohne Besitzer) werden beim ersten `POST /api/setup` dem neuen Admin
  zugeordnet (`seed::adopt_and_seed`); `updated_by` wird dabei auf den Admin gesetzt.
- `KNOWDOCK_PASSWORD` wird ignoriert, beim Start wird eine Warnung geloggt; die alte Fingerprint-/Salt-Logik
  ist entfernt (der `meta`-Eintrag `salt` wird in der Migration gelöscht).
- Test: `tests/migration.rs` baut eine echte v1-Datenbank (Schema + Daten + alte Session) und prüft
  Migration, Übernahme und dass keine zusätzlichen Startseiten entstehen.

### Auth (`src/auth/**`)
- Endpunkte: `setup`, `invites/:token`, `register`, `login`, `login/totp`, `logout`, `me`,
  `account` (PATCH), `account/password`, `account/totp/setup|enable|disable`, `reset`,
  `tokens` (GET/POST/DELETE), `admin/users`, `admin/invites` (POST/GET/DELETE),
  `admin/users/:id/reset`, `admin/users/:id` (DELETE) – alle laut Vertrag.
- Argon2id mit m=19 MiB, t=2, p=1 (PHC-String), min. 10 / max. 256 Zeichen, Prüfung gegen eingebettete
  Liste häufiger Passwörter (`src/common_passwords.txt`, Top-1000 + häufige lange/deutsche Varianten),
  E-Mail getrimmt + kleingeschrieben.
- Unbekannte E-Mail → Prüfung gegen einen prozessweit einmalig erzeugten Dummy-Hash (gleiche Laufzeit).
- Sessions: Cookie `kd_session` (HttpOnly, SameSite=Strict, Path=/, `Secure` bei
  `KNOWDOCK_SECURE_COOKIE=1`), 256-Bit-Zufall, in der DB nur SHA-256, 30 Tage gleitend
  (Verlängerung höchstens 1×/Stunde), bei Login neue Session-ID + Verwerfen der bisherigen Session
  (keine Session-Fixation), Passwortänderung beendet alle anderen Sessions.
- TOTP (RFC 6238, SHA1, 6 Stellen, 30 s, ±1 Fenster) mit `hmac`+`sha1`, kein Wiederverwenden desselben
  Zeitschritts (`users.totp_last_step`), Secret mit ChaCha20-Poly1305 verschlüsselt, Schlüssel aus
  `KNOWDOCK_SECRET` (SHA-256) oder `<data>/secret.key` (32 Byte, 0600). 10 einmalige Backup-Codes (SHA-256).
  Login-Ticket: 5 min gültig, einmalig, max. 5 Fehlversuche.
- Rate-Limit: 10/Minute pro IP und 10/15 Minuten pro E-Mail (bzw. Benutzer-ID beim 2FA-Schritt) für
  Login/2FA/Setup/Register; `KNOWDOCK_TRUST_PROXY` wie bisher.
- CSRF für Cookie-Requests (siehe Abweichung 2), Bearer-Requests ohne CSRF.
- API-Tokens: `kd_<base62>`, nur SHA-256 gespeichert, Klartext nur einmal, Scope `read`/`write`,
  `lastUsed` höchstens 1×/Minute, Bearer auf Konto-/Admin-/Token-Endpunkten → 403.
- Sicherheit: Vergleiche in konstanter Zeit (`crypto::ct_eq`), Body-Limits (JSON 4 MiB, Assets 20 MiB + 256 KiB,
  `/mcp` 4 MiB), Einladungs-/Reset-Tokens werden im Trace-Log maskiert, keine E-Mails/Passwörter/Tokens in Logs.

### Zugriffskontrolle (`src/acl.rs`)
- Zentral: `effective_role(conn, user_id, page_id) -> rusqlite::Result<Option<Role>>`
  (rekursive CTE über Vorfahren + `shares`; höchste Rolle gewinnt).
- Alle Seiten-, Such-, Backlink-, Graph-, Asset-, Export-, Papierkorb-, Freigabe- und MCP-Endpunkte
  laufen darüber; ohne Zugriff → 404.
- `/api/tree` liefert eigene Seiten + geteilte Teilbäume, fremde Wurzeln mit `parentId: null` und Eintrag in
  `sharedRoots` (`{ id, role, ownerName }`); `PageMeta` um `ownerId`, `role`, `shared`, `updatedBy` erweitert.
- Suche/Backlinks/Graph/Assets/Export/Papierkorb sind auf zugängliche bzw. eigene Seiten beschränkt.
- Wikilink-Auflösung beim Schreiben nur über Seiten, auf die der Schreibende zugreifen darf.
- SSE: Broadcast + Filter pro Verbindung (nur zugängliche Seiten, Rolle/Parent je Empfänger berechnet),
  `access`-Event an betroffene Benutzer bei Freigabeänderungen, beim endgültigen Löschen geteilter Seiten
  und beim Löschen eines Benutzers; Zugangsdaten werden alle 60 s neu geprüft (siehe Nachtrag).

### Freigaben (`src/shares.rs`, Regeln in `src/pages.rs`)
- `GET/PUT /api/pages/:id/shares`, `DELETE /api/pages/:id/shares/:userId` (nur Owner; unbekannte E-Mail →
  404 `user_not_found`, sich selbst → 400, ungültige Rolle → 400).
- `edit` darf: Inhalt/Titel/Icon ändern, Unterseiten anlegen (Owner = Besitzer des Teilbaums), innerhalb des
  geteilten Teilbaums verschieben, Unterseiten in den Papierkorb legen, Bilder hochladen.
- Nicht-Owner dürfen nicht aus dem geteilten Teilbaum heraus/hinein verschieben und keine Freigabe-Wurzel
  löschen.

### MCP (`src/mcp.rs`)
- `POST /mcp`: JSON-RPC 2.0, zustandslos, Antworten als `application/json`; `GET`/`DELETE /mcp` → 405 (Allow: POST).
- Nur `Authorization: Bearer kd_…`; Origin-Header (falls vorhanden) muss zum Host passen.
- `initialize` (Versionen `2025-06-18` / `2025-03-26`, sonst neueste eigene), `notifications/initialized`,
  `ping`, `tools/list`, `tools/call`; Batches und Notifications (→ 202) werden behandelt.
- 8 Tools mit JSON-Schema und agent-freundlichen Beschreibungen; Schreibttools nur bei Scope `write`.
  `initialize` liefert zusätzlich `instructions` (Seitenbaum, Markdown, `[[Wikilinks]]`).
- Integrationstest: initialize → tools/list (read vs. write) → create/get/update/list/search/backlinks/move/delete.

### Seed (`src/seed.rs`)
- Willkommensseiten werden beim ersten Setup erzeugt (bzw. v1-Seiten übernommen); das Flag `meta.seeded`
  verhindert doppelte Startseiten.
- Seite „Tastenkürzel" ergänzt um `Strg+U` (Unterstreichen) und „Text markieren → Formatierungsleiste".

### Neue Abhängigkeiten (alle rein Rust, musl-tauglich)
`chacha20poly1305 0.10`, `getrandom 0.4`, `hmac 0.12`, `sha1 0.10`, `sha2 0.10` (Cargo.lock ist aktualisiert,
`cargo build --release --locked` läuft durch).

## 2. Abweichungen vom Vertrag / von der Aufgabenstellung

1. **`effective_role`-Signatur**: `-> rusqlite::Result<Option<Role>>` statt `-> Option<Role>` – DB-Fehler werden
   nicht verschluckt. Aufrufer sind `role_or_404` / `require_write` / `require_owner`.
2. **CSRF**: `X-Requested-With: knowdock` ist bei jedem nicht-GET-Request mit Cookie-Auth Pflicht. Der
   `Content-Type` wird nur geprüft, wenn ein solcher Header vorhanden ist oder ein Body gesendet wird
   (bodylose `DELETE`/`POST` ohne Content-Type sind erlaubt). Grund: der Web-Client setzt für bodylose
   Requests keinen Content-Type; eine strikte Prüfung würde Löschen/Wiederherstellen/Logout brechen.
   Sicherheit bleibt erhalten (Cross-Site-Formulare können den Custom-Header nicht setzen).
3. **403 statt 404 bei sichtbaren, aber nicht berechtigten Seiten**: Leser, die schreiben wollen, und
   Nicht-Owner bei Freigaben erhalten 403 (`forbidden`). 404 gibt es für Seiten ohne jeglichen Zugriff und
   für alles im Papierkorb, das nicht dem Aufrufer gehört (Wiederherstellen/Purge).
4. **Zusätzliche Tabelle `login_tickets`** für das 2FA-Ticket (einmalig, 5 min, max. 5 Fehlversuche) – in der
   Aufgabenliste nicht genannt, aber für „kein Wiederverwenden" nötig.
5. **Einladungen werden im Klartext gespeichert**, weil `GET /api/admin/invites` die Tokens zurückgeben muss.
6. **Reset-Link**: `POST /api/admin/users/:id/reset` erzeugt nur den Link (24 h, einmalig, alte Links des
   Benutzers verfallen). 2FA-Deaktivierung, Beenden der Sessions **und Widerruf der API-Tokens** passieren
   beim **Einlösen** (`POST /api/reset`).
7. **Rate-Limit zusätzlich** auf `POST /api/reset` (pro IP), um Brute-Force auf Reset-Tokens zu bremsen.
8. **Passwortliste**: Die reine Top-1000-Liste enthält keinen Eintrag mit ≥ 10 Zeichen und wäre damit
   wirkungslos gewesen. Deshalb: Top-1000 + ~80 häufige lange/deutsche Varianten, und der Test prüft zusätzlich
   das Basiswort hinter angehängten Ziffern/Sonderzeichen (`passwort123`, `qwerty2024!`).
9. **Verschieben**: Eine Seite kann nur unter einen Parent mit demselben Besitzer verschoben werden
   (Baumintegrität) – zusätzlich zur „nicht aus dem/in den geteilten Teilbaum"-Regel für Nicht-Owner.
10. **Löschen als Nicht-Owner** ist auch dann verboten, wenn im Teilbaum irgendeine Freigabe hängt
    (nicht nur die eigene Freigabe-Wurzel) – so verliert niemand unbemerkt Zugriff. Die gelöschte Seite
    landet im Papierkorb des Besitzers (der Grantee kann sie nicht wiederherstellen).
11. **Assets**: `Cache-Control: private, max-age=31536000, immutable` (statt `public`); `docs/API.md` wurde
    entsprechend angepasst. Die Sichtbarkeit hängt jetzt vom Benutzer ab, gemeinsame Caches dürfen die
    Antwort nicht zwischen Benutzern wiederverwenden.
12. **Wikilink-Neuauflösung** (`resolve_title` beim Anlegen/Umbenennen/Löschen von Seiten) erfolgt aus Sicht
    des **Besitzers der Quellseite**; die Auflösung beim Schreiben aus Sicht des Schreibenden.
13. **MCP**: Schreibtool mit Lese-Token → **normales JSON-RPC-Ergebnis mit `isError: true`** und
    verständlichem Text („Dieses Token hat nur Leserechte …"), bewusst kein HTTP 403 – MCP-Clients zeigen
    Tool-Ergebnisse deutlich besser an als HTTP-Fehler. Unbekanntes Tool/ungültige Parameter → JSON-RPC-Fehler
    (-32602/-32601), Ausführungsfehler (z. B. fehlende Berechtigung) → `isError: true`.
14. **JSON-Body-Limit** von 16 MiB auf 4 MiB gesenkt (Seiteninhalte); Assets unverändert 20 MiB.
15. **Freigaben auf Seiten im Papierkorb** sind bewusst erlaubt (der Owner kann so den Zugriff widerrufen,
    bevor er die Seite wiederherstellt).

## 3. Offen

- Nichts blockierend. Der musl-Build konnte hier (Windows) nicht ausgeführt werden; alle neuen Crates sind
  reine Rust-Crates ohne C-Abhängigkeit.
- Design-Frage ohne Server-Bezug: Ein `edit`-Grantee, der eine Unterseite löscht, legt sie in den Papierkorb
  des Besitzers und kann sie selbst nicht wiederherstellen. Der Vertrag erlaubt das Löschen, definiert aber
  keinen Rückweg – Entscheidung liegt beim Koordinator.

## 4. Hinweise für das Frontend

- Bei **allen** nicht-GET-Requests `X-Requested-With: knowdock` senden (der Client tut das bereits);
  `Content-Type` nur mit Body nötig. `EventSource` braucht nichts (GET).
- Neue Fehlercodes: `csrf`, `rate_limited`, `weak_password`, `invalid_email`, `invalid_name`, `email_mismatch`,
  `email_taken`, `invalid_invite`, `invalid_token`, `invalid_code`, `user_not_found`, `self_share`,
  `invalid_role`, `totp_already_enabled`, `totp_not_prepared`, `totp_not_enabled`, `setup_done`, `self_delete`,
  `forbidden`, `insufficient_scope`.
- 404 = kein Zugriff (Existenz unbekannt) bzw. fremder Papierkorb, 403 = sichtbar, aber Aktion nicht erlaubt
  (z. B. Rolle `read`).
- `/api/tree`: `sharedRoots` enthält die Wurzeln fremder Teilbäume; deren `parentId` ist `null`.
  `PageMeta` hat zusätzlich `ownerId`, `role`, `shared`, `updatedBy`.
- SSE: `page`-Events enthalten die Rolle des jeweiligen Empfängers; `access` → Baum neu laden. Nach
  `deleted`/`restored` können IDs fehlen, die für den Empfänger nicht sichtbar waren. Der Server prüft die
  Zugangsdaten alle 60 s und beendet den Stream bei Logout/Passwortwechsel/Reset/Token-Widerruf – der Client
  verbindet sich dann neu und bekommt 401.
- Ein frisch hochgeladenes Bild ist nur für den Hochladenden lesbar, bis es in einer Seite referenziert wird
  (dann für alle, die diese Seite lesen dürfen).
- Export und Papierkorb enthalten nur eigene Seiten.
- Nach dem Aktivieren von 2FA ist der dabei verwendete Code im selben 30-s-Fenster nicht erneut gültig
  (kein Wiederverwenden) – beim sofortigen Test-Login ggf. kurz warten oder Backup-Code nehmen.
- Admin-Reset-Link: erst das Einlösen setzt das Passwort, deaktiviert 2FA, beendet alle Sessions und
  widerruft die API-Tokens des Benutzers.

## 5. Tests

`cargo test` – 85 Tests grün:
- Unit-Tests in `src/**` (Krypto, Passwort-Policy, TOTP inkl. RFC-6238-Vektoren, ACL, Rate-Limiter, MCP-Schema, …)
- `tests/api.rs` – Seiten, Baum, Suche, Graph, Assets, Export, Events, Seed, Freigaben, Body-Limit
- `tests/auth.rs` – Setup/Login/Session-Fixation, Rate-Limits (IP/E-Mail/Proxy), CSRF, Einladungen, TOTP,
  Passwortwechsel, API-Tokens, Admin/Reset/Löschen, Reset widerruft Tokens, Löschen entzieht Zugangsdaten
- `tests/sharing.rs` – Isolation, Rollen `read`/`edit`, Teilbaum-Regeln, fremde Geschwister, Assets,
  Wikilinks, SSE-Filter
- `tests/mcp.rs` – initialize/tools/list/Tool-Aufrufe, Lese-Token (`isError`), Transport-Regeln, Zugriffskontrolle
- `tests/migration.rs` – v1-Datenbank → v2, Tabellenbestand, Server-Schlüssel

---

## Nachtrag: Korrekturen und Review-Befunde

### Auftrags-Korrekturen
1. **Assets**: `Cache-Control` auf `private, max-age=31536000, immutable` umgestellt
   (`src/assets.rs`), `docs/API.md` (Zeile „GET `/api/assets/:id`") entsprechend angepasst; Test in
   `tests/api.rs` prüft den neuen Wert.
2. **MCP**: Schreibttool mit Lese-Token liefert jetzt ein normales JSON-RPC-Ergebnis mit `isError: true`
   und dem Text „Dieses Token hat nur Leserechte: Schreibende Tools (…) stehen damit nicht zur Verfügung.
   Bitte ein API-Token mit Scope \"write\" verwenden." (HTTP 200). Schreibttools erscheinen bei
   Lese-Tokens weiterhin nicht in `tools/list`.

### Review-Agent: Befunde und Behandlung
Der unabhängige Review (Zugriffskontrolle, Auth, Datenlecks, SQL) fand **keinen** Weg, fremde Seiten zu
lesen oder zu schreiben, und bestätigte die korrekte Parameter-Nummerierung in allen CTE-Queries. Behandelt:

| # | Befund | Behandlung |
|---|---|---|
| 1 | Rate-Limit-Schlüssel = ungeprüfte E-Mail (bis 4 MB) → Memory-DoS | **behoben**: Schlüssel wird als SHA-256 gespeichert; überlange E-Mail/Passwort werden beim Login vor der teuren Arbeit abgewiesen |
| 2 | SSE-Stream prüft Zugangsdaten nie erneut (nach Logout/Passwortwechsel/Token-Widerruf flossen weiter Events) | **behoben**: Re-Validierung alle 60 s im Stream, sonst endet er |
| 3 | `read`-Rolle darf Bilder hochladen | **nicht geändert** (bewusst): Upload hat keinen Seitenbezug, jeder Nutzer hat einen eigenen Baum; ein reiner Leser kann ein Bild nicht in eine geteilte Seite einfügen. Ein Lese-**Token** kann ohnehin nicht hochladen |
| 4 | Passwort-Reset widerruft keine API-Tokens | **behoben**: `POST /api/reset` löscht auch `api_tokens` des Benutzers (Kompromittierungs-Fall) |
| 5 | Geschwister-Queries ohne Owner-Filter: fremde `afterId`/`beforeId` beeinflusste die Sortierung | **behoben**: alle vier Queries filtern zusätzlich auf `owner_id`; fremde Geschwister → 400 `invalid_sibling` |
| 6 | `totp_disable`: Code wiederverwendbar (Race, veralteter `totp_last_step`) | **behoben**: Benutzer wird in der Schreib-Transaktion neu geladen |
| 7 | Freigaben auf Seiten im Papierkorb | **bewusst erlaubt** (siehe Abweichung 15): Widerruf vor dem Wiederherstellen ist sicherheitsrelevanter als das theoretische Existenzleck |
| 8 | `restore`/`purge` lieferten 403 an Grantees (verriet die Existenz) | **behoben**: Papierkorb ist privat → 404 für alles, was nicht dem Aufrufer gehört |
| 9 | `purge` sendete kein `deleted`-Event (Papierkorb-Ansicht anderer Sessions blieb veraltet) | **behoben**: gezieltes `deleted`-Event an den Besitzer (Seiten existieren nicht mehr → keine DB-Filterung möglich) |
| 10 | CSRF lässt bodylose Requests ohne Content-Type durch | **bewusst** (Abweichung 2), der `X-Requested-With`-Header ist der tragende Schutz |
| 11 | MCP `move_page` behandelte fehlendes `parentId` wie `null` | **behoben**: fehlendes `parentId` → JSON-RPC-Fehler `-32602` |
| 12 | `edit`-Grantee löscht in den Papierkorb des Besitzers | Design-Frage (siehe „Offen") |

Zusätzlich abgesichert: `top_share_root` hat eine Tiefen-Obergrenze (Schutz vor einer – eigentlich
unmöglichen – Zyklus-Kette in den Daten).

### Ergebnis nach den Korrekturen
- `cargo test`: **85 Tests grün** (38 Unit, 15 `api`, 15 `auth`, 10 `sharing`, 5 `mcp`, 2 `migration`)
- `cargo clippy --all-targets -- -D warnings`: **grün, keine Warnungen**
- `cargo check --release --locked`: grün (Docker-Build-Pfad)
