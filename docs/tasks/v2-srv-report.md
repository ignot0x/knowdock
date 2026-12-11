# Final report v2 – Agent `srv` (server)

> Note: historical report. The software and these documents have since been translated from German to English.

Status: implementation complete, `cargo test` (85 tests) and `cargo clippy --all-targets -- -D warnings` are green.
Only `server/**` was edited (plus this report and the one line in `docs/API.md` about
`Cache-Control`). No git commits.

## 1. Done

### Migration v2 (`src/db.rs`, migration #3)
- New tables: `users`, `sessions` (new: `token_hash`, `user_id`; old single-user sessions are discarded),
  `invites`, `password_resets`, `totp_backup_codes`, `shares(page_id, user_id, role)`, `api_tokens`,
  additionally `login_tickets` (see deviations).
- `pages.owner_id`, `pages.updated_by`, `assets.owner_id` (incl. index `idx_pages_owner`).
- Existing v1 data (pages/assets without owner) is assigned to the new admin on the first `POST /api/setup`
  (`seed::adopt_and_seed`); `updated_by` is set to the admin in the process.
- `KNOWDOCK_PASSWORD` is ignored, a warning is logged at startup; the old fingerprint/salt logic
  is removed (the `meta` entry `salt` is deleted in the migration).
- Test: `tests/migration.rs` builds a real v1 database (schema + data + old session) and checks
  migration, adoption and that no additional start pages are created.

### Auth (`src/auth/**`)
- Endpoints: `setup`, `invites/:token`, `register`, `login`, `login/totp`, `logout`, `me`,
  `account` (PATCH), `account/password`, `account/totp/setup|enable|disable`, `reset`,
  `tokens` (GET/POST/DELETE), `admin/users`, `admin/invites` (POST/GET/DELETE),
  `admin/users/:id/reset`, `admin/users/:id` (DELETE) – all per contract.
- Argon2id with m=19 MiB, t=2, p=1 (PHC string), min. 10 / max. 256 characters, checked against the embedded
  list of common passwords (`src/common_passwords.txt`, top 1000 + common long/German variants),
  email trimmed + lowercased.
- Unknown email → check against a dummy hash generated once per process (same runtime).
- Sessions: cookie `kd_session` (HttpOnly, SameSite=Strict, Path=/, `Secure` when
  `KNOWDOCK_SECURE_COOKIE=1`), 256-bit random, only SHA-256 in the DB, 30 days sliding
  (extension at most once per hour), new session ID on login + discarding the previous session
  (no session fixation), a password change ends all other sessions.
- TOTP (RFC 6238, SHA1, 6 digits, 30 s, ±1 window) with `hmac`+`sha1`, no reuse of the same
  time step (`users.totp_last_step`), secret encrypted with ChaCha20-Poly1305, key from
  `KNOWDOCK_SECRET` (SHA-256) or `<data>/secret.key` (32 bytes, 0600). 10 one-time backup codes (SHA-256).
  Login ticket: valid for 5 min, single use, max. 5 failed attempts.
- Rate limit: 10/minute per IP and 10/15 minutes per email (or user ID for the 2FA step) for
  login/2FA/setup/register; `KNOWDOCK_TRUST_PROXY` as before.
- CSRF for cookie requests (see deviation 2), Bearer requests without CSRF.
- API tokens: `kd_<base62>`, only SHA-256 stored, plaintext only once, scope `read`/`write`,
  `lastUsed` at most once per minute, Bearer on account/admin/token endpoints → 403.
- Security: constant-time comparisons (`crypto::ct_eq`), body limits (JSON 4 MiB, assets 20 MiB + 256 KiB,
  `/mcp` 4 MiB), invite/reset tokens are masked in the trace log, no emails/passwords/tokens in logs.

### Access control (`src/acl.rs`)
- Central: `effective_role(conn, user_id, page_id) -> rusqlite::Result<Option<Role>>`
  (recursive CTE over ancestors + `shares`; the highest role wins).
- All page, search, backlink, graph, asset, export, trash, share and MCP endpoints
  run through it; without access → 404.
- `/api/tree` returns own pages + shared subtrees, foreign roots with `parentId: null` and an entry in
  `sharedRoots` (`{ id, role, ownerName }`); `PageMeta` extended by `ownerId`, `role`, `shared`, `updatedBy`.
- Search/backlinks/graph/assets/export/trash are restricted to accessible or own pages.
- Wikilink resolution when writing only over pages the writer may access.
- SSE: broadcast + filter per connection (only accessible pages, role/parent computed per recipient),
  `access` event to affected users on share changes, on the permanent deletion of shared pages
  and on the deletion of a user; credentials are re-checked every 60 s (see addendum).

### Shares (`src/shares.rs`, rules in `src/pages.rs`)
- `GET/PUT /api/pages/:id/shares`, `DELETE /api/pages/:id/shares/:userId` (owner only; unknown email →
  404 `user_not_found`, yourself → 400, invalid role → 400).
- `edit` may: change content/title/icon, create subpages (owner = owner of the subtree), move within the
  shared subtree, put subpages in the trash, upload images.
- Non-owners may not move out of/into the shared subtree and may not delete a share root.

### MCP (`src/mcp.rs`)
- `POST /mcp`: JSON-RPC 2.0, stateless, responses as `application/json`; `GET`/`DELETE /mcp` → 405 (Allow: POST).
- Only `Authorization: Bearer kd_…`; Origin header (if present) must match the host.
- `initialize` (versions `2025-06-18` / `2025-03-26`, otherwise the latest own one), `notifications/initialized`,
  `ping`, `tools/list`, `tools/call`; batches and notifications (→ 202) are handled.
- 8 tools with JSON schema and agent-friendly descriptions; write tools only with scope `write`.
  `initialize` additionally returns `instructions` (page tree, Markdown, `[[Wikilinks]]`).
- Integration test: initialize → tools/list (read vs. write) → create/get/update/list/search/backlinks/move/delete.

### Seed (`src/seed.rs`)
- Welcome pages are created on first setup (or v1 pages adopted); the flag `meta.seeded`
  prevents duplicate start pages.
- Page "Keyboard shortcuts" extended by `Ctrl+U` (underline) and "select text → formatting toolbar".

### New dependencies (all pure Rust, musl-compatible)
`chacha20poly1305 0.10`, `getrandom 0.4`, `hmac 0.12`, `sha1 0.10`, `sha2 0.10` (Cargo.lock is updated,
`cargo build --release --locked` runs through).

## 2. Deviations from the contract / from the task

1. **`effective_role` signature**: `-> rusqlite::Result<Option<Role>>` instead of `-> Option<Role>` – DB errors are
   not swallowed. Callers are `role_or_404` / `require_write` / `require_owner`.
2. **CSRF**: `X-Requested-With: knowdock` is mandatory for every non-GET request with cookie auth. The
   `Content-Type` is only checked if such a header is present or a body is sent
   (bodyless `DELETE`/`POST` without Content-Type are allowed). Reason: the web client does not set a
   Content-Type for bodyless requests; a strict check would break delete/restore/logout.
   Security is maintained (cross-site forms cannot set the custom header).
3. **403 instead of 404 for visible but unauthorized pages**: readers who want to write, and
   non-owners for shares, get 403 (`forbidden`). 404 is used for pages without any access and
   for everything in the trash that does not belong to the caller (restore/purge).
4. **Additional table `login_tickets`** for the 2FA ticket (single use, 5 min, max. 5 failed attempts) – not
   named in the task list, but needed for "no reuse".
5. **Invites are stored in plaintext**, because `GET /api/admin/invites` has to return the tokens.
6. **Reset link**: `POST /api/admin/users/:id/reset` only creates the link (24 h, single use, old links of the
   user expire). 2FA deactivation, ending the sessions **and revoking the API tokens** happen
   when **redeeming** it (`POST /api/reset`).
7. **Rate limit additionally** on `POST /api/reset` (per IP), to slow down brute force on reset tokens.
8. **Password list**: the pure top-1000 list contains no entry with ≥ 10 characters and would thus have been
   ineffective. Therefore: top 1000 + ~80 common long/German variants, and the test additionally checks
   the base word behind appended digits/special characters (`passwort123`, `qwerty2024!`).
9. **Moving**: a page can only be moved under a parent with the same owner
   (tree integrity) – in addition to the "not out of/into the shared subtree" rule for non-owners.
10. **Deleting as non-owner** is forbidden even if any share hangs somewhere in the subtree
    (not only the own share root) – this way nobody loses access unnoticed. The deleted page
    lands in the owner's trash (the grantee cannot restore it).
11. **Assets**: `Cache-Control: private, max-age=31536000, immutable` (instead of `public`); `docs/API.md` was
    adjusted accordingly. Visibility now depends on the user, shared caches must not
    reuse the response between users.
12. **Wikilink re-resolution** (`resolve_title` when creating/renaming/deleting pages) happens from the point of view
    of the **owner of the source page**; the resolution when writing from the point of view of the writer.
13. **MCP**: write tool with a read token → **normal JSON-RPC result with `isError: true`** and
    an understandable text ("This token has read-only permissions …"), deliberately no HTTP 403 – MCP clients
    display tool results much better than HTTP errors. Unknown tool/invalid parameters → JSON-RPC error
    (-32602/-32601), execution errors (e.g. missing permission) → `isError: true`.
14. **JSON body limit** lowered from 16 MiB to 4 MiB (page contents); assets unchanged at 20 MiB.
15. **Shares on pages in the trash** are deliberately allowed (the owner can revoke access this way
    before restoring the page).

## 3. Open

- Nothing blocking. The musl build could not be run here (Windows); all new crates are
  pure Rust crates without C dependency.
- Design question without server relation: an `edit` grantee who deletes a subpage puts it into the trash
  of the owner and cannot restore it themselves. The contract allows deleting, but does not define
  a way back – the decision lies with the coordinator.

## 4. Notes for the frontend

- Send `X-Requested-With: knowdock` with **all** non-GET requests (the client already does this);
  `Content-Type` only needed with a body. `EventSource` needs nothing (GET).
- New error codes: `csrf`, `rate_limited`, `weak_password`, `invalid_email`, `invalid_name`, `email_mismatch`,
  `email_taken`, `invalid_invite`, `invalid_token`, `invalid_code`, `user_not_found`, `self_share`,
  `invalid_role`, `totp_already_enabled`, `totp_not_prepared`, `totp_not_enabled`, `setup_done`, `self_delete`,
  `forbidden`, `insufficient_scope`.
- 404 = no access (existence unknown) or foreign trash, 403 = visible, but action not allowed
  (e.g. role `read`).
- `/api/tree`: `sharedRoots` contains the roots of foreign subtrees; their `parentId` is `null`.
  `PageMeta` additionally has `ownerId`, `role`, `shared`, `updatedBy`.
- SSE: `page` events contain the role of the respective recipient; `access` → reload tree. After
  `deleted`/`restored` IDs may be missing that were not visible to the recipient. The server checks the
  credentials every 60 s and ends the stream on logout/password change/reset/token revocation – the client
  then reconnects and gets 401.
- A freshly uploaded image is only readable by the uploader until it is referenced in a page
  (then for everyone who may read that page).
- Export and trash contain only own pages.
- After enabling 2FA, the code used for it is not valid again within the same 30 s window
  (no reuse) – when testing the login immediately, wait briefly or use a backup code.
- Admin reset link: only redeeming it sets the password, disables 2FA, ends all sessions and
  revokes the user's API tokens.

## 5. Tests

`cargo test` – 85 tests green:
- Unit tests in `src/**` (crypto, password policy, TOTP incl. RFC 6238 vectors, ACL, rate limiter, MCP schema, …)
- `tests/api.rs` – pages, tree, search, graph, assets, export, events, seed, shares, body limit
- `tests/auth.rs` – setup/login/session fixation, rate limits (IP/email/proxy), CSRF, invites, TOTP,
  password change, API tokens, admin/reset/delete, reset revokes tokens, delete revokes access
- `tests/sharing.rs` – isolation, roles `read`/`edit`, subtree rules, foreign siblings, assets,
  wikilinks, SSE filter
- `tests/mcp.rs` – initialize/tools/list/tool calls, read token (`isError`), transport rules, access control
- `tests/migration.rs` – v1 database → v2, table inventory, server key

---

## Addendum: corrections and review findings

### Task corrections
1. **Assets**: `Cache-Control` changed to `private, max-age=31536000, immutable`
   (`src/assets.rs`), `docs/API.md` (line "GET `/api/assets/:id`") adjusted accordingly; test in
   `tests/api.rs` checks the new value.
2. **MCP**: write tool with a read token now returns a normal JSON-RPC result with `isError: true`
   and the text "This token has read-only permissions: write tools (…) are therefore not available.
   Please use an API token with scope \"write\"." (HTTP 200). Write tools still do not appear in
   `tools/list` for read tokens.

### Review agent: findings and handling
The independent review (access control, auth, data leaks, SQL) found **no** way to read or write
foreign pages, and confirmed the correct parameter numbering in all CTE queries. Handled:

| # | Finding | Handling |
|---|---|---|
| 1 | Rate limit key = unverified email (up to 4 MB) → memory DoS | **fixed**: key is stored as SHA-256; overly long email/password are rejected at login before the expensive work |
| 2 | SSE stream never re-checks credentials (after logout/password change/token revocation events kept flowing) | **fixed**: re-validation every 60 s in the stream, otherwise it ends |
| 3 | `read` role may upload images | **not changed** (deliberately): upload has no page relation, every user has their own tree; a pure reader cannot insert an image into a shared page. A read **token** cannot upload anyway |
| 4 | Password reset does not revoke API tokens | **fixed**: `POST /api/reset` also deletes the user's `api_tokens` (compromise case) |
| 5 | Sibling queries without owner filter: foreign `afterId`/`beforeId` influenced the sorting | **fixed**: all four queries additionally filter by `owner_id`; foreign siblings → 400 `invalid_sibling` |
| 6 | `totp_disable`: code reusable (race, stale `totp_last_step`) | **fixed**: user is reloaded in the write transaction |
| 7 | Shares on pages in the trash | **deliberately allowed** (see deviation 15): revocation before restoring is more security-relevant than the theoretical existence leak |
| 8 | `restore`/`purge` returned 403 to grantees (revealed existence) | **fixed**: trash is private → 404 for everything that does not belong to the caller |
| 9 | `purge` sent no `deleted` event (trash view of other sessions stayed stale) | **fixed**: targeted `deleted` event to the owner (pages no longer exist → no DB filtering possible) |
| 10 | CSRF lets bodyless requests without Content-Type through | **deliberate** (deviation 2), the `X-Requested-With` header is the supporting protection |
| 11 | MCP `move_page` treated a missing `parentId` like `null` | **fixed**: missing `parentId` → JSON-RPC error `-32602` |
| 12 | `edit` grantee deletes into the owner's trash | Design question (see "Open") |

Additionally hardened: `top_share_root` has a depth limit (protection against an – actually
impossible – cycle chain in the data).

### Result after the corrections
- `cargo test`: **85 tests green** (38 unit, 15 `api`, 15 `auth`, 10 `sharing`, 5 `mcp`, 2 `migration`)
- `cargo clippy --all-targets -- -D warnings`: **green, no warnings**
- `cargo check --release --locked`: green (Docker build path)
