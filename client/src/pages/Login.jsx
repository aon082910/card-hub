import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth.jsx';
import { useLanguage } from '../i18n.jsx';
import { api } from '../api.js';

// Sign-in page. While an account has no password yet (a new install, or after reset-password), it also
// offers the setup-code form: the code is printed only to the server log, never shown here.
// With the second step on, a right password leads to the code page (authenticator code or backup code).
// "Sign in with single sign-on" shows only when the server has it set up.
export default function Login() {
  const { login, loginCode, setup } = useAuth();
  const { t } = useLanguage();
  const [status, setStatus] = useState(null);
  const [mode, setMode] = useState('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [stepCode, setStepCode] = useState('');

  useEffect(() => {
    // Back from the single sign-on provider: a plain error, or a hand-bound admin's second step.
    const q = new URLSearchParams(window.location.search);
    if (q.get('sso_error')) setError(q.get('sso_error'));
    if (q.get('second_step') === '1') setMode('code');
    if (q.get('sso_error') || q.get('second_step')) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  useEffect(() => {
    api.authStatus().then((s) => {
      setStatus(s);
      if (s.first_run) setMode('setup');
    }).catch(() => setStatus(null));
  }, []);

  function errorMessage(err) {
    if (!err || err.status === 0) return t('login_network_error');
    if (err.status === 429) return t('login_too_many');
    if (err.status >= 500) return t('login_server_error');
    return t('login_error');
  }

  async function handleLogin(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await login(username, password);
      if (r && r.second_step) {
        setPassword('');
        setStepCode('');
        setMode('code');
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  // The second step (AoN Sign-In S-2FA-5): 5 minutes and 5 tries, then the password is needed again.
  async function handleCode(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await loginCode(stepCode);
    } catch (err) {
      const m = /"step_ended":true/.test(err.message || '');
      if (m) {
        setMode('login');
        setError(t('login_code_ended'));
      } else if (err.status === 401) setError(t('login_code_wrong'));
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSetup(e) {
    e.preventDefault();
    setError(null);
    if ([...password].length < 12) return setError(t('login_setup_short'));
    if (password !== repeat) return setError(t('login_setup_mismatch'));
    setBusy(true);
    try {
      await setup({ username, code, password, repeat });
    } catch (err) {
      if (err.status === 401) setError(t('login_setup_wrong'));
      else if (err.status === 403) setError(t('login_setup_not_local'));
      else if (err.status === 400 || err.status === 409) {
        const m = /"error":"([^"]+)"/.exec(err.message || '');
        setError(m ? m[1] : errorMessage(err));
      } else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function switchMode(next) {
    setMode(next);
    setError(null);
    setPassword('');
    setRepeat('');
  }

  if (mode === 'code') {
    return (
      <div className="login-shell">
        <form className="login-card" onSubmit={handleCode}>
          <h1>{t('login_code_title')}</h1>
          <p className="hint-text">{t('login_code_intro')}</p>
          {error && <p className="error-text">{error}</p>}
          <label>{t('login_code_label')}
            <input value={stepCode} onChange={(e) => setStepCode(e.target.value)} autoFocus autoComplete="one-time-code" inputMode="text" spellCheck={false} required />
          </label>
          <button className="btn primary" type="submit" disabled={busy}>{busy ? t('login_signing_in') : t('login_sign_in')}</button>
          <p className="hint-text"><a href="#" onClick={(e) => { e.preventDefault(); switchMode('login'); }}>{t('login_setup_back')}</a></p>
        </form>
      </div>
    );
  }

  if (mode === 'setup') {
    return (
      <div className="login-shell">
        <form className="login-card" onSubmit={handleSetup}>
          <h1>{t('login_setup_title')}</h1>
          <p className="hint-text">{t('login_setup_intro')}</p>
          {status && !status.setup_local && <p className="error-text">{t('login_setup_not_local')}</p>}
          {error && <p className="error-text">{error}</p>}
          <label>{t('login_username')}
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus autoComplete="username" required />
          </label>
          <label>{t('login_setup_code')}
            <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX-XXXX-XXXX" autoComplete="one-time-code" spellCheck={false} required />
          </label>
          <label>{t('login_setup_password')}
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={12} autoComplete="new-password" required />
          </label>
          <label>{t('login_setup_repeat')}
            <input type="password" value={repeat} onChange={(e) => setRepeat(e.target.value)} minLength={12} autoComplete="new-password" required />
          </label>
          <button className="btn primary" type="submit" disabled={busy}>{busy ? t('login_setup_saving') : t('login_setup_submit')}</button>
          <p className="hint-text"><a href="#" onClick={(e) => { e.preventDefault(); switchMode('login'); }}>{t('login_setup_back')}</a></p>
        </form>
      </div>
    );
  }

  return (
    <div className="login-shell">
      <form className="login-card" onSubmit={handleLogin}>
        <h1>{t('login_title')}</h1>
        <p className="hint-text">{t('login_subtitle')}</p>
        {error && <p className="error-text">{error}</p>}
        <label>{t('login_username')}
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus autoComplete="username" />
        </label>
        <label>{t('login_password')}
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        <button className="btn primary" type="submit" disabled={busy}>{busy ? t('login_signing_in') : t('login_sign_in')}</button>
        {status && status.sso_enabled && (
          <a className="btn" href="/api/auth/oidc/start" style={{ textAlign: 'center' }}>{t('login_sso')}</a>
        )}
        {status && status.setup_pending && (
          <p className="hint-text"><a href="#" onClick={(e) => { e.preventDefault(); switchMode('setup'); }}>{t('login_setup_link')}</a></p>
        )}
        {status && status.registration_enabled && (
          <p className="hint-text">New here? <Link to="/register">Create an account</Link></p>
        )}
      </form>
    </div>
  );
}
