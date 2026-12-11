# Task: Agent `backend`

You are one of three parallel agents (coordinator + `gfx` + `app`). First read `CLAUDE.md` and `docs/API.md`. You edit ONLY `server/**`. No git commits.

Build the Rust server in `server/` (crate name `knowdock`, binary `knowdock`) exactly according to `docs/API.md`:
- axum (current version), tokio, rusqlite with `bundled` (FTS5 enabled), serde, uuid v7, argon2, rust-embed (folder `../web/dist`, feature such that a missing dist does not fail `cargo build` – e.g. create an empty folder via build.rs), tower-http (compression only for API JSON; static files are served pre-compressed), zip for export, tracing.
- SQLite: WAL mode, `synchronous=NORMAL`, migrations at startup, one writer connection behind a mutex + small read pool (or `spawn_blocking`) – never block the async runtime.
- Implement fractional indexing for `sortKey` (Base62) yourself + unit tests.
- Wikilink parser (`[[Title]]`, `[[Title|Alias]]`, ignore code spans/code blocks) + link resolution including links that can be resolved later.
- FTS5 table with triggers or manual sync; search with prefix matching, robust against special characters in the query (escape!).
- SSE `/api/events` via tokio broadcast.
- Login rate limit in-memory per IP.
- Configuration via env (see API.md). Local default data folder `./data` if `/data` does not exist.
- Integration tests (`server/tests/`) with the real router against a temporary DB: auth on/off, CRUD, 409 conflict, move incl. cycle rejection, soft delete/restore/purge, search, backlinks, asset upload, export ZIP structure.
- Release profile: `lto = true`, `codegen-units = 1`, `opt-level = 3`, `strip = true`, `panic = "abort"`.
- Must build with `x86_64-unknown-linux-musl` (Alpine) – no dependencies on OpenSSL/system libs.

Done when `cargo test` and `cargo clippy -- -D warnings` are green and `cargo run` listens on :8080. At the end report briefly: structure, deviations from the contract (there should be none – if in doubt, better ask), open items.
