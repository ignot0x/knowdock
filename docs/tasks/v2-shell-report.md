# Abschlussbericht v2: Agent `shell` (App-Rahmen, Konten, Animationen)

Stand: Auftrag `docs/tasks/v2-shell.md` umgesetzt.
`cd web && npm run typecheck && npm test && npm run build` ist grün (272 Tests in 16 Dateien, Build ok).
Zusätzlich wurden alle Flows im Headless-Chrome gegen den Mock durchgespielt (Einrichtung, Login mit TOTP und Backup-Code, Einladung, Reset, Einstellungen, 2FA mit QR, Tokens, Admin, Teilen, Nur-lesen, Drag&Drop, Inhaltsbreite, Animationen) – ohne Konsolenfehler.

Bearbeitet wurden nur die freigegebenen Pfade (`web/src/main.ts`, `web/src/core/api.ts`, `store.ts`, `mock.ts`, `idb.ts`, `scheduler.ts`, `web/src/ui/**` außer `editor/`, `code/`, `graph/`). Keine git-Commits, keine npm-Pakete.

---

## Erledigt

### 1. API-Client (`core/api.ts`)
- Header `X-Requested-With: knowdock` auf allen Requests; `X-Client-Id` weiterhin auf allen Nicht-GET-Requests.
- Alle v2-Endpunkte: `/me` (`{ setup, user }`), Setup, Einladung, Registrierung, Login + TOTP, Logout, Konto, Passwort, TOTP-Setup/Enable/Disable, Reset, API-Tokens, Admin (Benutzer, Einladungen, Reset-Link, Löschen), Baum mit `sharedRoots`, Freigaben.
- `apiErrorText()` liefert deutsche Fehlertexte ohne technische Codes.
- 401 löst `onUnauthorized` nur außerhalb der Auth-Endpunkte aus (falsches Passwort ist keine abgelaufene Sitzung).
- Mock (`core/mock.ts`): Mehrbenutzer, Sitzung, Einladungen, Freigaben mit Rollen, echtes TOTP (RFC 6238, WebCrypto), Backup-Codes, Tokens, Admin, `access`-Event, v1-Zustand wird beim Setup dem ersten Admin zugeordnet.
  - `?mock` leer → Ersteinrichtung, `?mock=demo` Anna (Admin) + Bob mit einer Freigabe (`&as=anna` meldet Anna an), `?mock&reset` verwirft den gespeicherten Zustand einmalig.

### 2. Auth-Screens (`ui/auth.ts`, ersetzt `ui/login.ts`)
- Ersteinrichtung (Name, E-Mail, Passwort + Wiederholung, Stärke-Anzeige), Login, TOTP-Schritt (6-stelliges Feld mit Auto-Submit, Paste, „Backup-Code verwenden“), Einladung annehmen (`/invite/<token>`), Passwort zurücksetzen (`/reset/<token>`).
- Fehlermeldungen verraten nicht, ob eine E-Mail existiert; passwortmanager-freundlich (`autocomplete="username"`, `current-password`, `new-password`, `one-time-code`, `inputmode="numeric"`).
- Eckig, Theme-Farben aus `theme.ts`, responsive, kleine Animationen (Einblenden, Fehler-Shake, Stärke-Balken, Button-Press); respektiert `prefers-reduced-motion` und die App-Einstellung.
- Einladungs-/Reset-Link öffnet auch angemeldet (Hinweis „Konto wechseln“, „Zurück zur App“); nach Erfolg wird die URL auf `/` bereinigt.

### 3. Einstellungen (`ui/settings.ts`, `ui/widgets.ts`, `ui/qr.ts`, `ui/clipboard.ts`)
- Erreichbar über die Kontozeile unten in der Sidebar und über die Palette („Einstellungen“).
- **Konto**: Name ändern, Passwort ändern (mit Stärke-Anzeige), Abmelden.
- **Sicherheit**: 2FA einrichten (Passwort bestätigen → QR-Code aus eigenem Encoder, Secret zum Abtippen, Code bestätigen → Backup-Codes anzeigen/kopieren/herunterladen), 2FA deaktivieren.
- **API-Tokens**: Name + Scope, Token einmalig anzeigen + kopieren, Liste mit „zuletzt benutzt“, widerrufen, MCP-Kurzanleitung mit Kopierbefehl.
- **Admin** (nur für Admins): Benutzerliste, Einladung erstellen + Link kopieren, Reset-Link erzeugen, Benutzer löschen mit Bestätigung.
- **Darstellung**: Design (System/Dunkel/Hell), Inhaltsbreite (Normal/Voll), Bewegung (System/Reduziert/Vollständig).

### 4. Teilen (`ui/share.ts`, `ui/sidebar.ts`, `core/store.ts`)
- „Teilen“-Button in der Topbar (nur Owner) und Menüpunkt im Baum; Dialog mit E-Mail, Rolle (Lesen/Bearbeiten), Liste mit Rollenwechsel und Entfernen.
- Sidebar: Abschnitt „Mit mir geteilt“ (mit Besitzername), Freigabe-Symbol an eigenen geteilten Seiten.
- Rolle `read`: Editor read-only, keine Bearbeiten-Aktionen im Menü, keine Hover-Buttons, Badge „Nur lesen“ in der Topbar.
- `access`-Event lädt den Baum neu; Rollenregeln liegen im Store (`canEdit`, `canCreate`, `canDelete`, `canMove`, `canShare`) und greifen auch bei Drag&Drop.

### 5. Inhaltsbreite
- Standard 900 px (`theme.layout.contentMaxWidth`), Toggle in der Topbar, Palette-Befehl und Strg+Shift+F, Einstellung in localStorage (`kd-width`), Übergang animiert.
- Editor-API von `wys` eingebaut: `setContentWidth(900)` normal, `setContentWidth(0)` voll; während der Animation werden Zwischenwerte in px übergeben. `setReadOnly` wird beim Laden und bei Rollenwechsel gesetzt. Die neuen Editor-Shortcuts (Strg+U, Strg+Shift+S/H, Strg+Alt+1..3, Strg+Shift+7/8/9) werden global nicht überschrieben.

### 6. Animationen & Smooth Scroll
- Gemeinsame Helfer in `ui/anim.ts` (Easing, `Tween`, kritisch gedämpfte `Spring`, Einstellung „Bewegung“); alles läuft über den Frame-Scheduler, es wird nur gerendert, solange animiert wird.
- **Scroll** (`ui/scroll.ts`): Mausrad weich animiert, Touchpad-Pixel-Deltas direkt + leicht geglättet, Touch-Trägheit beibehalten, Scrollbar blendet ein/aus, `scrollTo`/`reveal` gleiten (Suche, Caret folgen, Sprung zu Überschrift).
- **Seitenwechsel**: Fade + Slide (8 px, 140 ms).
- **Sidebar**: Auf-/Zuklappen mit Höhe + Pfeilrotation, gleitender Hover-Indikator, animierte Auswahlmarkierung, Drag&Drop mit weich ausweichenden Zeilen, Ein-/Ausklappen (Strg+\) und Mobile-Drawer mit Easing.
- **Overlays** (`ui/overlay.ts`): Palette, Menüs (auch Slash-Menü), Dialoge, Toasts, Einstellungen, Teilen, Papierkorb mit Scale 0.98→1 + Fade (120 ms), hartem Schatten, der mit einfährt, und schnellerem Ausblenden (80 ms).
- **Mikroanimationen**: Button-Press (1 px in den harten Schatten), Speichern-Badge (Slide/Fade, pulsierender Punkt beim Speichern).

### 7. Tests (neu)
- `ui/__tests__/qr.test.ts` (37): Struktur, Format-/Versionsinfo, Round-Trip mit eigenem Decoder, RS-Syndrome.
- `ui/__tests__/anim.test.ts` (10), `ui/__tests__/password.test.ts` (7).
- `core/__tests__/mock.test.ts` (13): Konto, Einladung, Login, 2FA, Teilen, Tokens, Admin.
- `core/__tests__/store.test.ts` (6): geteilte Teilbäume, Berechtigungen, `access`-Event.

---

## Geänderte Dateien

- **Geändert:** `web/src/core/api.ts`, `store.ts`, `mock.ts`, `idb.ts`, `scheduler.ts`; `web/src/main.ts`; `web/src/ui/app.ts`, `sidebar.ts`, `scroll.ts`, `dialog.ts`, `menu.ts`, `palette.ts`, `draw.ts`, `textfield.ts`, `theme.ts`, `ui.ts`
- **Gelöscht:** `web/src/ui/login.ts` (ersetzt durch `auth.ts`)
- **Neu:** `web/src/ui/anim.ts`, `auth.ts`, `overlay.ts`, `settings.ts`, `share.ts`, `widgets.ts`, `clipboard.ts`, `password.ts`, `qr.ts`; Tests siehe oben

### Schnittstellen, die andere Agents betreffen
- `core/scheduler.ts`: `Tween` und `easeOut` sind nach `ui/anim.ts` verschoben; `reducedMotion()` berücksichtigt zusätzlich die App-Einstellung (`setReducedMotion`). Der Editor importiert nur noch `sched`, `invalidate`, `Animator`, `reducedMotion`.
- `ui/ui.ts`: `UIEvent` hat zusätzlich `deltaMode` (0 = Pixel, 1 = Zeilen, 2 = Seiten).
- `ui/textfield.ts`: `FieldOpts.mask` (Passwortfelder), `draw(..., r?)` für den Overlay-Proxy, Mausrad wird durchgereicht.
- `ui/draw.ts`: neue Icons (share, settings, lock, key, user, shield, copy, width, logout, mail, download), `chevron()` mit Drehung, `setPanelShadow()`, `textButton(..., pressed)` mit hartem 2-px-Schatten.
- `ui/menu.ts`: Getter `ax`/`ay` (Ankerpunkt für den Scale-Effekt).
- `ui/scroll.ts`: `reveal()` gleitet immer (kurz beim Caret folgen, weich bei Sprüngen); `setY()` bricht eine laufende Feder ab.
- `ui/sidebar.ts`: `SidebarHost` hat zusätzlich `openSettings()`, `openShare(id)`, `userName()`.
- `ui/app.ts`: Konstruktor `(canvas, renderer, api, user)`; implementiert zusätzlich `SettingsHost` und `ShareHost`.

---

## Offen

- **Checkbox-Haken-Animation**: nicht umgesetzt. Die Checkbox wird im Editor gezeichnet (`ui/editor/**`, Bereich von `wys`); von außen gibt es keinen Hook. Vorschlag: `wys` blendet beim Umschalten einen kurzen Tween (z. B. 80–120 ms) für den Haken ein.
- **Seitenrand bei voller Breite**: Der Editor rechnet ihn selbst (56 px Desktop / 20 px Mobile) statt der im Auftrag genannten 48 px. `shell` übergibt deshalb `0` für „voll“ und 900 für „normal“.
- **Kein Test gegen den echten Server**: geprüft wurde nur gegen den Mock. Das 401-Verhalten einzelner Endpunkte (z. B. `/api/account/password`, `/api/account/totp/*`) ist angenommen: 401 bedeutet dort „falsche Eingabe“ und löst keinen Login-Screen aus.
- **README-Hinweise**: wie im Auftrag vorgesehen nicht erstellt (Koordinator).

---

## Annahmen

- **Cache pro Benutzer:** Der IndexedDB-Namespace ist `u:<userId>:` (Mock zusätzlich `mock:`), damit sich Konten am selben Browser keine Daten teilen.
- **Sitzung abgelaufen:** Login-Screen legt sich über die laufende App, nach erfolgreicher Anmeldung wird neu geladen.
- **Offline-Start:** zuletzt angemeldetes Konto aus localStorage (`kd-user`) plus Cache; ohne Cache erscheint der Login-Screen mit Hinweis „Server nicht erreichbar“.
- **Bewegung:** Einstellung mit drei Werten (System / Reduziert / Vollständig) in localStorage `kd-motion`.
- **Inhaltsbreite:** `theme.layout.contentMaxWidth` steht auf 900.
- **Text-Buttons:** haben jetzt einen harten 2-px-Schatten, damit der Button-Press sichtbar wird (Design-Regel „harter Versatz-Schatten“).
- **Mock-2FA:** `totpSetup` liefert zusätzlich `currentCode` (nur im Mock), damit die Einrichtung ohne Authenticator testbar ist.
- **Einladung mit fester E-Mail:** Das E-Mail-Feld ist schreibgeschützt; der Server muss die E-Mail prüfen (`400 email_mismatch`).
