//! Startinhalte für eine frische Installation.

use rusqlite::{OptionalExtension, Transaction};

use crate::error::ApiResult;
use crate::pages::insert_page;

pub const WELCOME_TITLE: &str = "Willkommen bei knowdock";
pub const SHORTCUTS_TITLE: &str = "Tastenkürzel";

const WELCOME: &str = r#"# Willkommen bei knowdock

knowdock ist dein selbst gehosteter Ort für Notizen in **Markdown**. Alles, was du hier schreibst, wird automatisch gespeichert.

> [!note] Erste Schritte
> Drücke `Strg+K` für die Befehlspalette oder tippe `/` am Zeilenanfang für das Slash-Menü.

## Checkliste

- [x] knowdock starten
- [ ] Diese Seite lesen
- [ ] Eine eigene Seite anlegen
- [ ] Mit `[[` eine andere Seite verlinken

## Formatierung

| Syntax | Ergebnis |
|---|---|
| `**fett**` | **fett** |
| `*kursiv*` | *kursiv* |
| `` `code` `` | `code` |
| `[[Seite]]` | Link auf eine Seite |

## Code

```rust
fn main() {
    println!("Hallo knowdock!");
}
```

## Zitat

> Schreiben ist Denken auf Papier.

## Weiter

Alle Tastenkürzel findest du unter [[Tastenkürzel]].
"#;

const SHORTCUTS: &str = r#"# Tastenkürzel

| Kürzel | Funktion |
|---|---|
| `Strg+K` | Befehlspalette (Suche, Befehle) |
| `/` | Slash-Menü am Zeilenanfang |
| `Strg+B` | Fett |
| `Strg+I` | Kursiv |
| `Strg+E` | Inline-Code |
| `Strg+F` | In Seite suchen |
| `[[` | Seitenlink einfügen |
| `F2` | Debug-Overlay |

Auf dem Mac gilt `Cmd` statt `Strg`.

Zurück zu [[Willkommen bei knowdock]].
"#;

/// Legt beim allerersten Start (leere DB) die Willkommensseiten an. Läuft nur einmal pro
/// Installation (Flag in `meta`), damit gelöschte Startseiten nicht wiederkommen.
pub fn seed_if_empty(tx: &Transaction) -> ApiResult<bool> {
    let done: Option<String> =
        tx.query_row("SELECT value FROM meta WHERE key = 'seeded'", [], |r| r.get(0)).optional()?;
    if done.is_some() {
        return Ok(false);
    }
    let count: i64 = tx.query_row("SELECT COUNT(*) FROM pages", [], |r| r.get(0))?;
    if count == 0 {
        let welcome = insert_page(tx, None, None, WELCOME_TITLE, WELCOME, Some("👋"))?;
        insert_page(tx, Some(&welcome), None, SHORTCUTS_TITLE, SHORTCUTS, Some("⌨️"))?;
        tracing::info!("Startinhalte angelegt");
    }
    tx.execute("INSERT INTO meta (key, value) VALUES ('seeded', '1')", [])?;
    Ok(count == 0)
}
