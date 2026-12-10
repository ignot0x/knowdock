/** Login-Formular (einzige DOM-UI): schlicht, eckig, gleiche Farben wie die App. */
import type { Api } from '../core/api';
import { ApiError, NetworkError } from '../core/api';
import { css, themes } from './theme';

export function showLogin(api: Api): Promise<void> {
  const pref = localStorage.getItem('kd-theme');
  const th = pref === 'light' || pref === 'dark' ? themes[pref] : matchMedia('(prefers-color-scheme: light)').matches ? themes.light : themes.dark;
  const c = (x: number) => css(x);

  const style = document.createElement('style');
  style.textContent = `
    .kd-login { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: ${c(th.bg)};
      font-family: kd-sans, Inter, system-ui, sans-serif; color: ${c(th.text)}; z-index: 10; }
    .kd-login form { width: min(360px, calc(100vw - 32px)); background: ${c(th.bgElevated)}; border: 1px solid ${c(th.lineStrong)};
      box-shadow: 4px 4px 0 ${c(th.shadow)}; padding: 28px; box-sizing: border-box; }
    .kd-login .brand { display: flex; align-items: center; gap: 10px; font: 700 11px kd-mono, 'JetBrains Mono', ui-monospace, monospace;
      letter-spacing: .08em; text-transform: uppercase; margin-bottom: 28px; }
    .kd-login .brand i { width: 10px; height: 10px; background: ${c(th.accent)}; display: inline-block; }
    .kd-login label { display: block; font: 500 11px kd-mono, 'JetBrains Mono', ui-monospace, monospace; text-transform: uppercase;
      letter-spacing: .06em; color: ${c(th.textMuted)}; margin-bottom: 8px; }
    .kd-login input { width: 100%; box-sizing: border-box; height: 40px; border: 1px solid ${c(th.lineStrong)}; border-radius: 0;
      background: ${c(th.bg)}; color: ${c(th.text)}; padding: 0 12px; font: 400 16px kd-sans, Inter, system-ui, sans-serif; outline: none; }
    .kd-login input:focus { border-color: ${c(th.accent)}; }
    .kd-login button { margin-top: 16px; width: 100%; height: 40px; border: 0; border-radius: 0; background: ${c(th.accent)};
      color: ${c(th.accentText)}; font: 600 13px kd-sans, Inter, system-ui, sans-serif; cursor: pointer; }
    .kd-login button:disabled { opacity: .6; cursor: default; }
    .kd-login button:focus-visible { outline: 1px solid ${c(th.accent)}; outline-offset: 2px; }
    .kd-login .err { min-height: 18px; margin-top: 12px; font: 500 12px kd-sans, Inter, system-ui, sans-serif; color: ${c(th.danger)}; }
  `;
  document.head.appendChild(style);
  const wrap = document.createElement('div');
  wrap.className = 'kd-login';
  wrap.innerHTML = `
    <form autocomplete="on">
      <div class="brand"><i></i>knowdock</div>
      <label for="kd-pw">Passwort</label>
      <input id="kd-pw" name="password" type="password" autocomplete="current-password" required autofocus />
      <button type="submit">Anmelden</button>
      <div class="err" role="alert"></div>
    </form>`;
  document.body.appendChild(wrap);
  const form = wrap.querySelector('form')!;
  const input = wrap.querySelector('input')!;
  const btn = wrap.querySelector('button')!;
  const err = wrap.querySelector('.err') as HTMLDivElement;
  setTimeout(() => input.focus(), 0);

  return new Promise((resolve) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      btn.disabled = true;
      err.textContent = '';
      try {
        await api.login(input.value);
        wrap.remove();
        style.remove();
        resolve();
      } catch (ex) {
        if (ex instanceof ApiError && ex.status === 401) err.textContent = 'Falsches Passwort.';
        else if (ex instanceof ApiError && ex.status === 429) err.textContent = 'Zu viele Versuche – bitte eine Minute warten.';
        else if (ex instanceof NetworkError) err.textContent = 'Server nicht erreichbar.';
        else err.textContent = 'Anmeldung fehlgeschlagen.';
        input.select();
      } finally {
        btn.disabled = false;
      }
    });
  });
}
