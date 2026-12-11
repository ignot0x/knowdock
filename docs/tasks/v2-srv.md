# Task v2: Agent `srv` (server)

Read `CLAUDE.md` and `docs/API.md` (contract; the sections "Auth … v2", "Data types", "Areas & sharing", "MCP interface" and the `access` event are NEW). You edit ONLY `server/**`. No git commits. In case of real contradictions in the contract: decide sensibly and mention it in the final report.

Implement, in this order, each with tests (`server/tests/`) and runnable:
1. **Migration v2**: tables `users`, `sessions` (new: user_id, token_hash), `invites`, `password_resets`, `totp_backup_codes`, `shares(page_id, user_id, role)`, `api_tokens`; `pages.owner_id`, `pages.updated_by`; `assets.owner_id`. Existing data (v1) is assigned to the first admin during setup. Remove the old single-user sessions + `KNOWDOCK_PASSWORD` logic (warning if the env var is set).
2. **Auth**: setup, register (invite), login (+TOTP ticket), logout, account, password, TOTP setup/enable/disable with backup codes, admin endpoints, reset links. Argon2id parameters per contract, dummy hash for unknown emails, rate limits per IP and per email, CSRF rule (`X-Requested-With: knowdock` + Content-Type) for cookie requests, secret key file + encryption of the TOTP secret (crate `chacha20poly1305` or `aes-gcm`; implement TOTP itself with `hmac`+`sha1` or use `totp-rs`; pure Rust crates, musl-compatible). List of common passwords (e.g. top 1000) as an embedded file.
3. **Access control** centrally as a function `effective_role(conn, user_id, page_id) -> Option<Role>` (recursive CTE over ancestors + shares). Secure ALL page, search, backlink, graph, asset, export and trash endpoints with it (contract: foreign/unauthorized → 404). `/api/tree` with `sharedRoots`. Wikilink resolution only over pages accessible to the writer. SSE: events only to authorized users (broadcast with per-connection filter), `access` event on share changes to the affected user.
4. **Shares**: share endpoints, rules for `edit` (see contract), move not out of/into the shared subtree (for non-owners).
5. **API tokens** (Bearer, scope read/write, update lastUsed at most once per minute).
6. **MCP** at `POST /mcp` per contract (JSON-RPC 2.0, Streamable-HTTP compatible, stateless; accept protocol versions `2025-06-18` and `2025-03-26`, otherwise return the latest own one). Tools with JSON schema. Good tool descriptions that explain to an AI agent how knowdock is organized (page tree, Markdown, `[[Wikilinks]]`). Integration test: initialize → tools/list (read vs write) → create/get/update/search via MCP.
7. Seed on setup: assign the welcome pages to the new admin (or create them on first setup), add to the page "Keyboard shortcuts": select text → formatting toolbar; Ctrl+U underline.

Security thoroughly: no timing leaks in token/hash comparisons (constant time), prevent session fixation, limits on body sizes, no sensitive data in logs.
Done when `cargo test` and `cargo clippy -- -D warnings` are green. At the end reply with a short summary + deviations.
