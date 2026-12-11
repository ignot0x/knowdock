//! Starter content: assigned to the new admin or newly created on first setup.

use rusqlite::{OptionalExtension, Transaction};

use crate::error::ApiResult;
use crate::pages::insert_page;

pub const WELCOME_TITLE: &str = "Welcome to knowdock";
pub const SHORTCUTS_TITLE: &str = "Keyboard shortcuts";

const WELCOME: &str = r#"# Welcome to knowdock

knowdock is your self-hosted place for notes in **Markdown**. Everything you write here is saved automatically.

> [!note] Getting started
> Press `Ctrl+K` for the command palette or type `/` at the start of a line for the slash menu.

## Checklist

- [x] Start knowdock
- [ ] Read this page
- [ ] Create a page of your own
- [ ] Link another page with `[[`

## Formatting

| Syntax | Result |
|---|---|
| `**bold**` | **bold** |
| `*italic*` | *italic* |
| `` `code` `` | `code` |
| `[[Page]]` | Link to a page |

## Code

```rust
fn main() {
    println!("Hello knowdock!");
}
```

## Quote

> Writing is thinking on paper.

## Next

You can find all keyboard shortcuts under [[Keyboard shortcuts]].
"#;

const SHORTCUTS: &str = r#"# Keyboard shortcuts

| Shortcut | Function |
|---|---|
| `Ctrl+K` | Command palette (search, commands) |
| `/` | Slash menu at the start of a line |
| `Ctrl+B` | Bold |
| `Ctrl+I` | Italic |
| `Ctrl+U` | Underline |
| `Ctrl+E` | Inline code |
| `Ctrl+F` | Find in page |
| `[[` | Insert page link |
| Select text | Formatting toolbar |
| `F2` | Debug overlay |

On the Mac, `Cmd` applies instead of `Ctrl`.

Back to [[Welcome to knowdock]].
"#;

/// On setup: assign existing pages/assets without an owner (v1) to the first admin and –
/// if the installation never had starter content – create the welcome pages.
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
            tracing::info!("Starter content created");
        }
        tx.execute("INSERT INTO meta (key, value) VALUES ('seeded', '1')", [])?;
    }
    Ok(())
}
