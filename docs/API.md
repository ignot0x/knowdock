# knowdock REST API (contract between server/ and web/)

Base: `/api`, JSON (UTF-8). Times: Unix milliseconds (`i64`). IDs: UUID v7 as string.
The server listens on `KNOWDOCK_ADDR` (default `0.0.0.0:8080`), data in `KNOWDOCK_DATA` (default `/data`, locally `./data`).
Error format: `{ "error": "code", "message": "text" }` with a matching HTTP status.

## Auth (multi-user, email + password, optional 2FA) — v2
`KNOWDOCK_PASSWORD` is gone (ignored, warning in the log). There is always auth.
**Initial setup:** If no user exists, `/api/me` returns `{ setup: true }`; `POST /api/setup` creates the first user as admin. Existing pages (from v1) then belong to this admin. `/api/setup` returns 409 as soon as a user exists.
**Registration** by invitation only (admin creates an invite link, valid for 7 days, single use).
**Passwords:** Argon2id (m=19 MiB, t=2, p=1), min. 10 characters, max. 256, checked against a built-in list of common passwords (`400 weak_password`). Emails are stored trimmed + lowercased.
**Sessions:** Cookie `kd_session` (HttpOnly, SameSite=Strict, Path=/, Secure when `KNOWDOCK_SECURE_COOKIE=1`), 256-bit random, stored in the DB only as SHA-256, 30 days sliding. New session ID on login. Changing the password ends all other sessions of the user.
**CSRF:** All non-GET requests with cookie auth must have `Content-Type: application/json` or `multipart/form-data` AND send the header `X-Requested-With: knowdock`, otherwise 403.
**Rate limit:** Login/2FA/setup/register: 10 attempts/minute per IP and 10/15 minutes per email → 429. Error messages do not reveal whether an email exists (dummy hash for an unknown email). `KNOWDOCK_TRUST_PROXY=1` as before.
**2FA (TOTP, RFC 6238, SHA1, 6 digits, 30 s, ±1 window, no reuse of the same code):** Secret encrypted (AES-256-GCM / ChaCha20-Poly1305) with a server key from `KNOWDOCK_SECRET` or an automatically generated file `<data>/secret.key` (0600). 10 backup codes (single use, hashed).
**API tokens:** `Authorization: Bearer kd_<base62>` is valid for `/api/*` (except account/admin/token endpoints → 403) and `/mcp`. Scope `read` only allows GET and read-only MCP tools (otherwise 403 `insufficient_scope`). Tokens are stored only as SHA-256, plaintext only once at creation. Bearer requests need no CSRF header.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/health` | – | `{"ok":true}` |
| GET | `/api/me` | – | `{ setup: bool, user: User \| null }` (never 401) |
| POST | `/api/setup` | `{ email, name, password }` | `201 User` + Session-Cookie |
| GET | `/api/invites/:token` | – | `{ email: string\|null, valid: true }` / 404 |
| POST | `/api/register` | `{ token, email, name, password }` | `201 User` + cookie. If the invite fixes an email address, it must match. 409 `email_taken` |
| POST | `/api/login` | `{ email, password }` | `200 { user: User }` + cookie, or `200 { totpRequired: true, ticket }` (ticket valid for 5 min), 401 `invalid_credentials`, 429 |
| POST | `/api/login/totp` | `{ ticket, code }` (6-digit code or backup code) | `200 { user }` + cookie / 401 |
| POST | `/api/logout` | – | 204 |
| PATCH | `/api/account` | `{ name }` | `User` |
| POST | `/api/account/password` | `{ current, next }` | 204 |
| POST | `/api/account/totp/setup` | `{ password }` | `{ secret, otpauthUrl }` (not active yet) |
| POST | `/api/account/totp/enable` | `{ code }` | `{ backupCodes: string[] }` |
| POST | `/api/account/totp/disable` | `{ password, code }` | 204 |
| GET | `/api/tokens` | – | `{ tokens: [{ id, name, scope, created, lastUsed }] }` |
| POST | `/api/tokens` | `{ name, scope: "read"\|"write" }` | `201 { id, name, scope, token }` |
| DELETE | `/api/tokens/:id` | – | 204 |
| GET | `/api/admin/users` | – | `{ users: User[] }` (admin only) |
| POST | `/api/admin/invites` | `{ email?: string }` | `201 { token, url: "/invite/<token>", expires }` |
| GET | `/api/admin/invites` | – | `{ invites: [{ token, email, expires }] }` |
| DELETE | `/api/admin/invites/:token` | – | 204 |
| POST | `/api/admin/users/:id/reset` | – | `{ url: "/reset/<token>" }` one-time link (24 h) to reset the password, disables 2FA and ends sessions |
| POST | `/api/reset` | `{ token, password }` | 204 |
| DELETE | `/api/admin/users/:id` | – | 204, deletes the user + their pages (not yourself) |

```ts
User = { id: string, email: string, name: string, isAdmin: boolean, totpEnabled: boolean, created: number }
```

## Data types
```ts
PageMeta = { id: string, parentId: string|null, title: string, icon: string|null,
             sortKey: string, rev: number, updated: number, hasChildren: boolean,
             ownerId: string, role: "owner"|"edit"|"read", shared: boolean, updatedBy: string|null }
Page     = PageMeta & { content: string, created: number }   // content = Markdown
```
`sortKey`: fractional index string (sorted lexicographically, Base62 `0-9A-Za-z`). Siblings are sorted by `sortKey`.
`title` is separate (not derived from the Markdown). Empty title => UI shows "Untitled".
`role`: effective role of the current user. `shared`: page (or an ancestor) is shared with someone (only relevant for the owner, for the icon). `updatedBy`: name of the last editor.

## Areas & sharing
Every user has their own page tree (`pages.owner_id`). An owner can share a page **incl. all (also future) subpages** with another user: role `read` or `edit`.
Effective role for a page = `owner` if it is the user's own page, otherwise the highest share on the page itself or an ancestor; none → 404 (not 403, so existence is not revealed).
`edit` may: change content/title/icon, create subpages within the shared subtree (owner = owner of the subtree), move within the subtree, put subpages (not the share root) in the trash, upload images. `read` may only read. Only the owner may share/change shares.
`GET /api/tree` returns own pages + all subtrees shared with me. The root of someone else's subtree has `parentId: null` for me and is listed in `sharedRoots`.
Search, backlinks, graph, wikilink resolution, SSE events: only over pages the user has access to. Trash, export: own pages only.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/api/tree` | – | `{ pages: PageMeta[], sharedRoots: [{ id, role, ownerName }] }` |
| GET | `/api/pages/:id/shares` | – | `{ shares: [{ userId, email, name, role }] }` (owner only) |
| PUT | `/api/pages/:id/shares` | `{ email, role: "read"\|"edit" }` | `{ shares: [...] }`; unknown email → 404 `user_not_found`; yourself → 400 |
| DELETE | `/api/pages/:id/shares/:userId` | – | 204 |

Assets: uploading user = owner; readable by every user who may read a page that references the asset (plus the owner).

## MCP interface (for AI agents)
`POST /mcp` — Model Context Protocol, transport "Streamable HTTP" (JSON-RPC 2.0), stateless (no session ID needed; `GET /mcp` → 405). Auth exclusively via `Authorization: Bearer kd_…`. Supports `initialize` (negotiate the current protocol version, `serverInfo: { name: "knowdock" }`, capability `tools`), `notifications/initialized`, `ping`, `tools/list`, `tools/call`. Responses as `application/json` (no SSE needed). Origin header, if present, must match the host.
Tools (results as text content in Markdown or compact JSON; errors as `isError: true`):
- read-only: `search_pages { query, limit? }`, `list_pages { parentId? }` (children or roots, with id/title/hasChildren), `get_page { id? , title? }` (Markdown incl. title, id, breadcrumb path), `get_backlinks { id }`
- write (only scope `write`, not in tools/list for `read`): `create_page { title, content?, parentId? }`, `update_page { id, title?, content?, mode?: "replace"|"append"|"prepend" }` (no rev – the server does not merge, last change wins, an SSE event is sent), `move_page { id, parentId, afterId? }`, `delete_page { id }` (trash)
Every tool with a clean `inputSchema` and a short, agent-friendly `description`.

## Pages
| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/api/pages` | `{ parentId?: string|null, title?: string, content?: string, afterId?: string|null, icon?: string }` | `201 Page`. Without `afterId` at the end of the siblings. |
| GET | `/api/pages/:id` | – | `Page` / 404 |
| PUT | `/api/pages/:id` | `{ rev: number, title?: string, content?: string, icon?: string|null }` | `Page` (rev+1). If `rev` ≠ current rev → `409 { error:"conflict", page: Page }` |
| POST | `/api/pages/:id/move` | `{ parentId: string|null, beforeId?: string|null, afterId?: string|null }` | `PageMeta`. The server computes `sortKey` between the neighbors. Cycle (into its own descendants) → 400 |
| DELETE | `/api/pages/:id` | – | 204. Soft delete incl. all descendants (trash) |
| GET | `/api/trash` | – | `{ pages: PageMeta[] }` |
| POST | `/api/pages/:id/restore` | – | `PageMeta` (restores the page + descendants deleted with it; if the parent is deleted → root) |
| DELETE | `/api/pages/:id/purge` | – | 204 delete permanently (only from trash) |

## Links, search, graph
Wikilinks: `[[Title]]` or `[[Title|display text]]` in the content. Resolution: exact title (case-insensitive), first page by `updated` desc. Links are re-indexed on every PUT/POST; unresolvable links are stored as `dst_title` and resolved as soon as a matching page is created/renamed.

| Method | Path | Response |
|---|---|---|
| GET | `/api/search?q=…&limit=20` | `{ results: [{ id, title, snippet }] }` — FTS5 over title+content, prefix search, `snippet` with `\u0001`…`\u0002` around matches |
| GET | `/api/pages/:id/backlinks` | `{ pages: [{ id, title, snippet }] }` |
| GET | `/api/graph` | `{ nodes: [{ id, title, parentId }], edges: [{ src, dst, kind: "link"|"child" }] }` |

## Assets (images)
| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/api/assets` | `multipart/form-data` field `file` (max 20 MB, only `image/*`) | `201 { id, url: "/api/assets/<id>", mime }` |
| GET | `/api/assets/:id` | – | Bytes, `Cache-Control: private, max-age=31536000, immutable` |

Markdown reference: `![alt](/api/assets/<id>)`.

## Export
`GET /api/export` → `application/zip`: folder structure follows the tree. Page without children: `Title.md`; page with children: `Title.md` + folder `Title/` with the children. File names sanitized, duplicates with ` (2)`. Assets under `_assets/`.

## Live-Updates
`GET /api/events` → `text/event-stream`. Events (`data:` JSON):
```ts
{ type: "page", page: PageMeta }       // created/changed/moved
{ type: "deleted", ids: string[] }
{ type: "restored", ids: string[] }
{ type: "access" }                     // my shares have changed → reload tree
```
Every write request may send the header `X-Client-Id`; the server echoes it as field `origin` in the event so the client can ignore its own echoes. Heartbeat comment every 25 s.

## Static files
Everything outside `/api` is served from the embedded `web/dist` (rust-embed). Unknown paths without a file extension → `index.html` (SPA). Files under `/assets/` (Vite hash) with `immutable` cache, `index.html`, `sw.js`, `manifest.webmanifest` with `no-cache`. Serves `.br`/`.gz` variants depending on `Accept-Encoding` if present in the build.
