/**
 * Auth screens (the only DOM UI): initial setup, login (with 2FA step), accept invite,
 * reset password. Plain, square, same colors as the app, password-manager friendly.
 */
import type { User } from '../contracts';
import { ApiError, apiErrorText, type Api } from '../core/api';
import { MIN_LEN, passwordError, passwordStrength } from './password';
import { css, themes, type Theme } from './theme';

export type AuthMode = 'setup' | 'login' | 'invite' | 'reset';

export interface AuthOpts {
  mode: AuthMode;
  /** Invite or reset token (from /invite/<token> or /reset/<token>) */
  token?: string;
  /** Notice above the form (e.g. “Session expired”) */
  notice?: string;
  /** currently logged-in user – opening an invite link while logged in */
  currentUser?: User | null;
}

type View = 'setup' | 'login' | 'totp' | 'backup' | 'invite' | 'invite-invalid' | 'reset';

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BRAND = '<div class="brand"><i></i>knowdock</div>';

function styles(th: Theme): string {
  const c = (x: number) => css(x);
  return `
    .kd-auth { position: fixed; inset: 0; z-index: 10; display: flex; overflow: auto; box-sizing: border-box; padding: 16px;
      background: ${c(th.bg)}; color: ${c(th.text)};
      font-family: kd-sans, Inter, system-ui, -apple-system, 'Segoe UI', sans-serif; -webkit-font-smoothing: antialiased; }
    .kd-auth form { margin: auto; width: min(400px, 100%); box-sizing: border-box; padding: 28px; background: ${c(th.bgElevated)};
      border: 1px solid ${c(th.lineStrong)}; box-shadow: 4px 4px 0 ${c(th.shadow)}; }
    .kd-auth .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 24px;
      font: 700 11px kd-mono, 'JetBrains Mono', ui-monospace, monospace; letter-spacing: .08em; text-transform: uppercase; }
    .kd-auth .brand i { width: 10px; height: 10px; background: ${c(th.accent)}; display: inline-block; }
    .kd-auth h1 { margin: 0 0 6px; font-family: inherit; font-size: 18px; font-weight: 600; line-height: 1.3; }
    .kd-auth .sub { margin: 0 0 20px; font-size: 13px; line-height: 1.5; color: ${c(th.textMuted)}; }
    .kd-auth .note { margin: 0 0 16px; padding: 10px 12px; border-left: 2px solid ${c(th.accent)}; background: ${c(th.bg)};
      font-size: 12px; line-height: 1.5; color: ${c(th.textMuted)}; }
    .kd-auth .note b { color: ${c(th.text)}; font-weight: 600; }
    .kd-auth label { display: block; margin: 16px 0 8px; font: 500 11px kd-mono, 'JetBrains Mono', ui-monospace, monospace;
      text-transform: uppercase; letter-spacing: .06em; color: ${c(th.textMuted)}; }
    .kd-auth input { display: block; width: 100%; box-sizing: border-box; height: 40px; padding: 0 12px; border-radius: 0; outline: none;
      border: 1px solid ${c(th.lineStrong)}; background: ${c(th.bg)}; color: ${c(th.text)};
      font: 400 16px kd-sans, Inter, system-ui, sans-serif; }
    .kd-auth input:focus { border-color: ${c(th.accent)}; }
    .kd-auth input[readonly] { color: ${c(th.textMuted)}; border-style: dashed; }
    .kd-auth input.otp { height: 48px; text-align: center; font: 500 22px kd-mono, 'JetBrains Mono', ui-monospace, monospace;
      letter-spacing: .5em; text-indent: .5em; }
    .kd-auth .meter { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; margin-top: 8px; }
    .kd-auth .meter i { height: 3px; background: ${c(th.lineStrong)}; }
    .kd-auth .meter-label { min-height: 16px; margin-top: 6px; font: 500 11px kd-mono, 'JetBrains Mono', ui-monospace, monospace;
      text-transform: uppercase; letter-spacing: .06em; color: ${c(th.textMuted)}; }
    .kd-auth button[type=submit] { margin-top: 20px; width: 100%; height: 40px; border: 0; border-radius: 0; cursor: pointer;
      background: ${c(th.accent)}; color: ${c(th.accentText)}; font: 600 13px kd-sans, Inter, system-ui, sans-serif;
      box-shadow: 2px 2px 0 ${c(th.shadow)}; }
    .kd-auth button[type=submit]:hover { filter: brightness(1.07); }
    .kd-auth button[type=submit]:active { transform: translate(1px, 1px); box-shadow: 1px 1px 0 ${c(th.shadow)}; }
    .kd-auth button[type=submit]:disabled { opacity: .6; cursor: default; }
    .kd-auth button:focus-visible, .kd-auth .link:focus-visible { outline: 1px solid ${c(th.accent)}; outline-offset: 2px; }
    .kd-auth .alt { margin-top: 16px; text-align: center; }
    .kd-auth .link { background: none; border: 0; padding: 4px; cursor: pointer; color: ${c(th.textMuted)};
      font: 500 12px kd-sans, Inter, system-ui, sans-serif; text-decoration: underline; text-underline-offset: 3px; }
    .kd-auth .link:hover { color: ${c(th.text)}; }
    .kd-auth .err { min-height: 18px; margin-top: 12px; font: 500 12px/1.5 kd-sans, Inter, system-ui, sans-serif; color: ${c(th.danger)}; }
    @media (max-width: 480px) { .kd-auth form { padding: 20px; } .kd-auth .brand { margin-bottom: 16px; } }
    @media (max-height: 560px) {
      .kd-auth form { padding: 18px 24px; }
      .kd-auth .brand { margin-bottom: 12px; }
      .kd-auth .sub { margin-bottom: 10px; }
      .kd-auth label { margin-top: 10px; }
    }`;
}

const PASSWORD_FIELDS = (autofocus: boolean): string => `
  <label for="kd-password">Password</label>
  <input id="kd-password" name="password" type="password" autocomplete="new-password" minlength="${MIN_LEN}" required${autofocus ? ' autofocus' : ''} />
  <div class="meter" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
  <div class="meter-label" id="kd-strength" aria-live="polite"></div>
  <label for="kd-password2">Repeat password</label>
  <input id="kd-password2" name="password-confirm" type="password" autocomplete="new-password" required />`;

const EMAIL_ATTRS = 'type="email" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" required';

/**
 * Shows the matching auth screen and resolves with the logged-in user.
 * Invite: `/invite/<token>`, reset password: `/reset/<token>` (path in the browser).
 */
export function showAuth(api: Api, opts: AuthOpts): Promise<User | null> {
  let pref: string | null = null;
  try { pref = localStorage.getItem('kd-theme'); } catch { /* */ }
  const th: Theme = pref === 'light' || pref === 'dark' ? themes[pref] : matchMedia('(prefers-color-scheme: light)').matches ? themes.light : themes.dark;
  const c = (x: number) => css(x);
  const style = document.createElement('style');
  style.textContent = styles(th);
  document.head.appendChild(style);
  const wrap = document.createElement('div');
  wrap.className = 'kd-auth';
  wrap.setAttribute('role', 'main');
  document.body.appendChild(wrap);
  document.documentElement.style.colorScheme = th.name;
  // release focus from the app (hidden textarea) so keyboard input lands in the form
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();

  return new Promise<User | null>((resolve) => {
    let view: View = opts.mode;
    let notice = opts.notice ?? '';
    let email = '';
    let inviteEmail: string | null = null;
    let ticket = '';
    let backupCode = '';
    let busy = false;
    let dead = false;

    const finish = (u: User | null): void => {
      if (dead) return;
      dead = true;
      wrap.remove();
      style.remove();
      resolve(u);
    };
    const go = (v: View, n = ''): void => {
      view = v;
      notice = n;
      render();
    };

    const noteBox = (): string => {
      const parts: string[] = [];
      // notice about the logged-in account only when switching accounts (invite/reset)
      if (opts.currentUser && (view === 'invite' || view === 'reset')) {
        parts.push(`Logged in as <b>${esc(opts.currentUser.name)}</b> (${esc(opts.currentUser.email)}). If you continue, you will switch accounts.`);
      }
      if (notice) parts.push(esc(notice));
      return parts.length ? `<div class="note">${parts.join('<br>')}</div>` : '';
    };
    const backLink = (): string =>
      opts.currentUser && (view === 'invite' || view === 'reset')
        ? '<div class="alt"><button type="button" class="link" data-act="app">Back to the app</button></div>'
        : '';

    const html = (): string => {
      switch (view) {
        case 'setup':
          return `<form autocomplete="on" novalidate>${BRAND}
            <h1>Initial setup</h1>
            <p class="sub">Create the first account – it becomes the administrator of this instance.</p>
            ${noteBox()}
            <label for="kd-name">Name</label>
            <input id="kd-name" name="name" type="text" autocomplete="name" required autofocus />
            <label for="kd-email">Email</label>
            <input id="kd-email" name="email" ${EMAIL_ATTRS} />
            ${PASSWORD_FIELDS(false)}
            <button type="submit">Create account</button>
            <div class="err" role="alert"></div>
          </form>`;
        case 'login':
          return `<form autocomplete="on" novalidate>${BRAND}
            <h1>Log in</h1>
            ${noteBox()}
            <label for="kd-email">Email</label>
            <input id="kd-email" name="email" ${EMAIL_ATTRS} autofocus />
            <label for="kd-password">Password</label>
            <input id="kd-password" name="password" type="password" autocomplete="current-password" required />
            <button type="submit">Log in</button>
            <div class="err" role="alert"></div>
            ${backLink()}
          </form>`;
        case 'totp':
          return `<form autocomplete="on" novalidate>${BRAND}
            <h1>Two-factor verification</h1>
            <p class="sub">Enter the 6-digit code from your authenticator app.</p>
            <label for="kd-email">Email</label>
            <input id="kd-email" name="email" ${EMAIL_ATTRS} readonly />
            <label for="kd-totp">Code</label>
            <input id="kd-totp" name="totp" class="otp" type="text" inputmode="numeric" autocomplete="one-time-code"
              pattern="[0-9]*" maxlength="6" required autofocus />
            <button type="submit">Verify</button>
            <div class="alt"><button type="button" class="link" data-act="backup">Use a backup code</button></div>
            <div class="err" role="alert"></div>
          </form>`;
        case 'backup':
          return `<form autocomplete="on" novalidate>${BRAND}
            <h1>Backup code</h1>
            <p class="sub">Each backup code can only be used once.</p>
            <label for="kd-backup">Backup code</label>
            <input id="kd-backup" name="backup-code" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" required autofocus />
            <button type="submit">Verify</button>
            <div class="alt"><button type="button" class="link" data-act="totp">Use an authenticator code</button></div>
            <div class="err" role="alert"></div>
          </form>`;
        case 'invite':
          return `<form autocomplete="on" novalidate>${BRAND}
            <h1>Accept invite</h1>
            <p class="sub">Create your account. The invite can only be used once.</p>
            ${noteBox()}
            <label for="kd-name">Name</label>
            <input id="kd-name" name="name" type="text" autocomplete="name" required autofocus />
            <label for="kd-email">Email</label>
            <input id="kd-email" name="email" ${EMAIL_ATTRS}${inviteEmail ? ' readonly' : ''} />
            ${PASSWORD_FIELDS(false)}
            <button type="submit">Create account</button>
            <div class="err" role="alert"></div>
            ${backLink()}
          </form>`;
        case 'invite-invalid':
          return `<form novalidate>${BRAND}
            <h1>Invalid invite</h1>
            <p class="sub">This invite link has expired or has already been used. Ask the administrator for a new invite.</p>
            <button type="button" class="link" data-act="login">Go to login</button>
            ${backLink()}
          </form>`;
        case 'reset':
          return `<form autocomplete="on" novalidate>${BRAND}
            <h1>New password</h1>
            <p class="sub">Set a new password. Two-factor protection and existing sessions will be reset.</p>
            ${noteBox()}
            ${PASSWORD_FIELDS(true)}
            <button type="submit">Save password</button>
            <div class="err" role="alert"></div>
            ${backLink()}
          </form>`;
      }
    };

    const render = (): void => {
      wrap.innerHTML = html();
      const form = wrap.querySelector('form')!;
      const $ = <T extends HTMLElement>(sel: string): T => wrap.querySelector(sel) as T;
      const err = $('.err') as HTMLDivElement | null;
      const btn = form.querySelector<HTMLButtonElement>('button[type=submit]');
      const setErr = (m: string): void => {
        if (!err) return;
        err.textContent = m;
      };
      const setBusy = (on: boolean): void => {
        busy = on;
        if (btn) btn.disabled = on;
      };
      const wireMeter = (pw: HTMLInputElement): void => {
        const segs = [...wrap.querySelectorAll<HTMLElement>('.meter i')];
        const lab = wrap.querySelector<HTMLElement>('#kd-strength');
        const colors = [c(th.danger), c(th.danger), c(th.warn), c(th.ok), c(th.ok)];
        const upd = (): void => {
          const s = passwordStrength(pw.value);
          segs.forEach((seg, i) => { seg.style.background = i < s.score ? colors[s.score] : ''; });
          if (lab) lab.textContent = pw.value ? s.label + (s.hint ? ' · ' + s.hint : '') : '';
        };
        pw.addEventListener('input', upd);
        upd();
      };
      const acts: Record<string, () => void> = {
        app: () => { location.href = '/' + location.search; },
        login: () => go('login'),
        backup: () => go('backup'),
        totp: () => go('totp'),
      };
      for (const el of wrap.querySelectorAll<HTMLElement>('[data-act]')) {
        el.addEventListener('click', () => acts[el.dataset.act ?? '']?.());
      }
      const em = wrap.querySelector<HTMLInputElement>('#kd-email');
      if (em && email) em.value = email;

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (busy) return;
        const name = wrap.querySelector<HTMLInputElement>('#kd-name');
        const pw = wrap.querySelector<HTMLInputElement>('#kd-password');
        const pw2 = wrap.querySelector<HTMLInputElement>('#kd-password2');
        const otp = wrap.querySelector<HTMLInputElement>('#kd-totp');
        const backup = wrap.querySelector<HTMLInputElement>('#kd-backup');
        setErr('');
        setBusy(true);
        try {
          if (view === 'setup') {
            if (!name!.value.trim()) { setErr('Please enter your name.'); return; }
            email = em!.value.trim();
            if (!EMAIL_RE.test(email)) { setErr('Please enter a valid email address.'); return; }
            const pe = passwordError(pw!.value, pw2!.value);
            if (pe) { setErr(pe); return; }
            finish(await api.setup({ email, name: name!.value.trim(), password: pw!.value }));
          } else if (view === 'login') {
            email = em!.value.trim();
            if (!email || !pw!.value) { setErr('Please enter email and password.'); return; }
            const res = await api.login({ email, password: pw!.value });
            if (res.totpRequired && res.ticket) { ticket = res.ticket; go('totp'); }
            else if (res.user) finish(res.user);
            else setErr('Login failed.');
          } else if (view === 'totp' || view === 'backup') {
            const code = (view === 'totp' ? otp!.value : backup!.value).trim();
            if (code.replace(/[\s-]/g, '').length < 6) { setErr(view === 'totp' ? 'Please enter the 6-digit code.' : 'Please enter a backup code.'); return; }
            const res = await api.loginTotp({ ticket, code });
            finish(res.user);
          } else if (view === 'invite') {
            if (!name!.value.trim()) { setErr('Please enter your name.'); return; }
            email = em!.value.trim();
            if (!EMAIL_RE.test(email)) { setErr('Please enter a valid email address.'); return; }
            const pe = passwordError(pw!.value, pw2!.value);
            if (pe) { setErr(pe); return; }
            finish(await api.register({ token: opts.token ?? '', email, name: name!.value.trim(), password: pw!.value }));
          } else if (view === 'reset') {
            const pe = passwordError(pw!.value, pw2!.value);
            if (pe) { setErr(pe); return; }
            await api.resetPassword({ token: opts.token ?? '', password: pw!.value });
            go('login', 'The password has been changed. Please log in.');
          }
        } catch (ex) {
          if (view === 'setup' && ex instanceof ApiError && ex.status === 409) {
            go('login', 'Setup has already been completed. Please log in.');
            return;
          }
          if (view === 'invite' && ex instanceof ApiError && ex.status === 404) { go('invite-invalid'); return; }
          setErr(apiErrorText(ex));
          if (view === 'login') pw?.select();
          else if (view === 'totp') otp?.select();
        } finally {
          setBusy(false);
        }
      });

      if (view === 'setup' || view === 'invite' || view === 'reset') wireMeter($<HTMLInputElement>('#kd-password'));
      if (view === 'totp') {
        const otp = $<HTMLInputElement>('#kd-totp');
        const digits = (s: string): string => s.replace(/\D/g, '').slice(0, 6);
        const send = (): void => { if (!busy) form.requestSubmit(); };
        // auto-submit as soon as 6 digits are entered
        otp.addEventListener('input', () => {
          const d = digits(otp.value);
          if (d !== otp.value) otp.value = d;
          setErr('');
          if (d.length === 6) send();
        });
        otp.addEventListener('paste', (e) => {
          e.preventDefault();
          const t = (e.clipboardData?.getData('text') ?? '').trim();
          const d = digits(t);
          if (d.length === 6) {
            otp.value = d;
            send();
          } else if (t.replace(/[\s-]/g, '').length >= 6) {
            backupCode = t; // looks like a backup code
            go('backup');
          } else otp.value = d;
        });
      }
      if (view === 'backup') {
        const inp = $<HTMLInputElement>('#kd-backup');
        if (backupCode) { inp.value = backupCode; backupCode = ''; }
      }
      wrap.querySelector<HTMLElement>('[autofocus]')?.focus();
    };

    const start = async (): Promise<void> => {
      if (opts.mode === 'invite') {
        wrap.innerHTML = `<form>${BRAND}<p class="sub">Loading…</p></form>`;
        try {
          const info = await api.invite(opts.token ?? '');
          inviteEmail = info.email;
          if (inviteEmail) email = inviteEmail;
        } catch (ex) {
          if (ex instanceof ApiError && ex.status === 404) view = 'invite-invalid';
          else notice = `${apiErrorText(ex)} Please reload the page.`;
        }
      }
      if (!dead) render();
    };
    void start();
  });
}
