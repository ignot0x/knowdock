//! Startinhalte: werden beim ersten Setup dem neuen Admin zugeordnet bzw. neu erzeugt.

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
| `Strg+U` | Unterstreichen |
| `Strg+E` | Inline-Code |
| `Strg+F` | In Seite suchen |
| `[[` | Seitenlink einfügen |
| Text markieren | Formatierungsleiste |
| `F2` | Debug-Overlay |

Auf dem Mac gilt `Cmd` statt `Strg`.

Zurück zu [[Willkommen bei knowdock]].
"#;

/// Beim Setup: vorhandene Seiten/Assets ohne Besitzer (v1) dem ersten Admin zuordnen und –
/// falls die Installation noch nie Startinhalte hatte – die Willkommensseiten anlegen.
pub fn adopt_and_seed(tx: &Transaction, admin_id: &str) -> ApiResult<()> {
    tx.execute(
        "UPDATE pages SET owner_id = ?1, updated_by = COALESCE(updated_by, ?1) WHERE owner_id IS NULL",
        [admin_id],
    )?;
    tx.execute("UPDATE assets SET owner_id = ?1 WHERE owner_id IS NULL", [admin_id])?;
    let seeded: Option<String> =
        tx.query_row("SELECT value FROM meta WHERE key = 'seeded'", [], |r| r.get(0)).optional()?;
    if seeded.is_none() {
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM pages", [], |r| r.get(0))?;
        if count == 0 {
            let welcome =
                insert_page(tx, None, None, WELCOME_TITLE, WELCOME, Some("👋"), admin_id, admin_id)?;
            insert_page(tx, Some(&welcome), None, SHORTCUTS_TITLE, SHORTCUTS, Some("⌨️"), admin_id, admin_id)?;
            tracing::info!("Startinhalte angelegt");
        }
        tx.execute("INSERT INTO meta (key, value) VALUES ('seeded', '1')", [])?;
    }
    Ok(())
}
