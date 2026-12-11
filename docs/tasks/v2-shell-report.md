# Final report v2: Agent `shell` (app shell, accounts, animations)

> Note: historical report. The software and these documents have since been translated from German to English.

Status: task `docs/tasks/v2-shell.md` implemented.
`cd web && npm run typecheck && npm test && npm run build` is green (272 tests in 16 files, build ok).
In addition, all flows were played through in headless Chrome against the mock (setup, login with TOTP and backup code, invite, reset, settings, 2FA with QR, tokens, admin, sharing, read-only, drag & drop, content width, animations) – without console errors.

Only the approved paths were edited (`web/src/main.ts`, `web/src/core/api.ts`, `store.ts`, `mock.ts`, `idb.ts`, `scheduler.ts`, `web/src/ui/**` except `editor/`, `code/`, `graph/`). No git commits, no npm packages.

---

## Done

### 1. API client (`core/api.ts`)
- Header `X-Requested-With: knowdock` on all requests; `X-Client-Id` still on all non-GET requests.
- All v2 endpoints: `/me` (`{ setup, user }`), setup, invite, registration, login + TOTP, logout, account, password, TOTP setup/enable/disable, reset, API tokens, admin (users, invites, reset link, delete), tree with `sharedRoots`, shares.
- `apiErrorText()` returns German error texts without technical codes.
- 401 triggers `onUnauthorized` only outside the auth endpoints (a wrong password is not an expired session).
- Mock (`core/mock.ts`): multi-user, session, invites, shares with roles, real TOTP (RFC 6238, WebCrypto), backup codes, tokens, admin, `access` event, v1 state is assigned to the first admin during setup.
  - `?mock` empty → initial setup, `?mock=demo` Anna (admin) + Bob with one share (`&as=anna` logs in Anna), `?mock&reset` discards the stored state once.

### 2. Auth screens (`ui/auth.ts`, replaces `ui/login.ts`)
- Initial setup (name, email, password + repeat, strength indicator), login, TOTP step (6-digit field with auto-submit, paste, "Use backup code"), accept invite (`/invite/<token>`), reset password (`/reset/<token>`).
- Error messages do not reveal whether an email exists; password-manager friendly (`autocomplete="username"`, `current-password`, `new-password`, `one-time-code`, `inputmode="numeric"`).
- Angular, theme colors from `theme.ts`, responsive, small animations (fade-in, error shake, strength bar, button press); respects `prefers-reduced-motion` and the app setting.
- Invite/reset link also opens when logged in (hint "Switch account", "Back to app"); after success the URL is cleaned up to `/`.

### 3. Settings (`ui/settings.ts`, `ui/widgets.ts`, `ui/qr.ts`, `ui/clipboard.ts`)
- Reachable via the account row at the bottom of the sidebar and via the palette ("Settings").
- **Account**: change name, change password (with strength indicator), log out.
- **Security**: set up 2FA (confirm password → QR code from own encoder, secret to type in, confirm code → show/copy/download backup codes), disable 2FA.
- **API tokens**: name + scope, show token once + copy, list with "last used", revoke, short MCP instructions with copy command.
- **Admin** (admins only): user list, create invite + copy link, generate reset link, delete user with confirmation.
- **Appearance**: theme (system/dark/light), content width (normal/full), motion (system/reduced/full).

### 4. Sharing (`ui/share.ts`, `ui/sidebar.ts`, `core/store.ts`)
- "Share" button in the topbar (owner only) and menu item in the tree; dialog with email, role (Read/Edit), list with role change and remove.
- Sidebar: section "Shared with me" (with owner name), share icon on own shared pages.
- Role `read`: editor read-only, no edit actions in the menu, no hover buttons, badge "Read-only" in the topbar.
- `access` event reloads the tree; role rules live in the store (`canEdit`, `canCreate`, `canDelete`, `canMove`, `canShare`) and also apply to drag & drop.

### 5. Content width
- Default 900 px (`theme.layout.contentMaxWidth`), toggle in the topbar, palette command and Ctrl+Shift+F, setting in localStorage (`kd-width`), animated transition.
- Editor API from `wys` integrated: `setContentWidth(900)` normal, `setContentWidth(0)` full; during the animation intermediate values are passed in px. `setReadOnly` is set on load and on role change. The new editor shortcuts (Ctrl+U, Ctrl+Shift+S/H, Ctrl+Alt+1..3, Ctrl+Shift+7/8/9) are not overridden globally.

### 6. Animations & smooth scroll
- Shared helpers in `ui/anim.ts` (easing, `Tween`, critically damped `Spring`, "Motion" setting); everything runs via the frame scheduler, rendering only happens while animating.
- **Scroll** (`ui/scroll.ts`): mouse wheel softly animated, trackpad pixel deltas directly + slightly smoothed, touch inertia kept, scrollbar fades in/out, `scrollTo`/`reveal` glide (search, follow caret, jump to heading).
- **Page change**: fade + slide (8 px, 140 ms).
- **Sidebar**: expand/collapse with height + arrow rotation, gliding hover indicator, animated selection marker, drag & drop with rows giving way softly, expand/collapse (Ctrl+\) and mobile drawer with easing.
- **Overlays** (`ui/overlay.ts`): palette, menus (also slash menu), dialogs, toasts, settings, share, trash with scale 0.98→1 + fade (120 ms), hard shadow that moves in, and faster fade-out (80 ms).
- **Micro-animations**: button press (1 px into the hard shadow), save badge (slide/fade, pulsing dot while saving).

### 7. Tests (new)
- `ui/__tests__/qr.test.ts` (37): structure, format/version info, round trip with own decoder, RS syndromes.
- `ui/__tests__/anim.test.ts` (10), `ui/__tests__/password.test.ts` (7).
- `core/__tests__/mock.test.ts` (13): account, invite, login, 2FA, sharing, tokens, admin.
- `core/__tests__/store.test.ts` (6): shared subtrees, permissions, `access` event.

---

## Changed files

- **Changed:** `web/src/core/api.ts`, `store.ts`, `mock.ts`, `idb.ts`, `scheduler.ts`; `web/src/main.ts`; `web/src/ui/app.ts`, `sidebar.ts`, `scroll.ts`, `dialog.ts`, `menu.ts`, `palette.ts`, `draw.ts`, `textfield.ts`, `theme.ts`, `ui.ts`
- **Deleted:** `web/src/ui/login.ts` (replaced by `auth.ts`)
- **New:** `web/src/ui/anim.ts`, `auth.ts`, `overlay.ts`, `settings.ts`, `share.ts`, `widgets.ts`, `clipboard.ts`, `password.ts`, `qr.ts`; tests see above

### Interfaces that affect other agents
- `core/scheduler.ts`: `Tween` and `easeOut` moved to `ui/anim.ts`; `reducedMotion()` additionally takes the app setting into account (`setReducedMotion`). The editor only imports `sched`, `invalidate`, `Animator`, `reducedMotion`.
- `ui/ui.ts`: `UIEvent` additionally has `deltaMode` (0 = pixels, 1 = lines, 2 = pages).
- `ui/textfield.ts`: `FieldOpts.mask` (password fields), `draw(..., r?)` for the overlay proxy, mouse wheel is passed through.
- `ui/draw.ts`: new icons (share, settings, lock, key, user, shield, copy, width, logout, mail, download), `chevron()` with rotation, `setPanelShadow()`, `textButton(..., pressed)` with hard 2 px shadow.
- `ui/menu.ts`: getters `ax`/`ay` (anchor point for the scale effect).
- `ui/scroll.ts`: `reveal()` always glides (short when following the caret, soft on jumps); `setY()` aborts a running spring.
- `ui/sidebar.ts`: `SidebarHost` additionally has `openSettings()`, `openShare(id)`, `userName()`.
- `ui/app.ts`: constructor `(canvas, renderer, api, user)`; additionally implements `SettingsHost` and `ShareHost`.

---

## Open

- **Checkbox tick animation**: not implemented. The checkbox is drawn in the editor (`ui/editor/**`, `wys`'s area); there is no hook from outside. Suggestion: `wys` fades in a short tween (e.g. 80–120 ms) for the tick when toggling.
- **Page margin at full width**: the editor computes it itself (56 px desktop / 20 px mobile) instead of the 48 px named in the task. `shell` therefore passes `0` for "full" and 900 for "normal".
- **No test against the real server**: only checked against the mock. The 401 behavior of individual endpoints (e.g. `/api/account/password`, `/api/account/totp/*`) is assumed: 401 there means "wrong input" and does not trigger a login screen.
- **README notes**: not written, as planned in the task (coordinator).

---

## Assumptions

- **Cache per user:** the IndexedDB namespace is `u:<userId>:` (mock additionally `mock:`), so that accounts in the same browser do not share data.
- **Session expired:** the login screen overlays the running app; after a successful login the app reloads.
- **Offline start:** last logged-in account from localStorage (`kd-user`) plus cache; without cache the login screen appears with the hint "Server unreachable".
- **Motion:** setting with three values (system / reduced / full) in localStorage `kd-motion`.
- **Content width:** `theme.layout.contentMaxWidth` is 900.
- **Text buttons:** now have a hard 2 px shadow so that the button press becomes visible (design rule "hard offset shadow").
- **Mock 2FA:** `totpSetup` additionally returns `currentCode` (mock only), so that setup can be tested without an authenticator.
- **Invite with fixed email:** the email field is read-only; the server must verify the email (`400 email_mismatch`).
