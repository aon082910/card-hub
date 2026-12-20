import React, { useEffect, useState } from 'react';
import { api } from '../api.js';

// Settings > Second step and single sign-on (AoN Sign-In 2.0.1).
// - Second step: an authenticator app (any TOTP app) plus 10 backup codes, asked for after the password.
// - Single sign-on link: an admin binds this account to the single sign-on provider by hand, from a password
//   sign-in, with the password and a current code. Only shown when the server has single sign-on set up.
// Single sign-on accounts have no password here; the provider asks for its own second step.

function serverError(err, fallback) {
  const m = /"error":"([^"]+)"/.exec((err && err.message) || '');
  return m ? m[1] : fallback;
}

function BackupCodes({ codes, onDone }) {
  return (
    <div className="hint-text" style={{ marginTop: '0.75rem' }}>
      <p><strong>Backup codes.</strong> Each works once, in place of an authenticator code. Save them somewhere safe now: Card-Hub keeps only fingerprints and cannot show them again.</p>
      <pre style={{ userSelect: 'all' }}>{codes.join('\n')}</pre>
      <button className="btn" type="button" onClick={onDone}>I saved them</button>
    </div>
  );
}

export default function AccountSecurity({ user, refresh }) {
  const [enrol, setEnrol] = useState(null); // { secret, uri, qr } while setting up
  const [code, setCode] = useState('');
  const [proof, setProof] = useState({ password: '', code: '' });
  const [codes, setCodes] = useState(null);
  const [msg, setMsg] = useState(null);

  useEffect(() => {
    // Back from the provider after a link round-trip.
    const q = new URLSearchParams(window.location.search);
    if (q.get('sso_link')) {
      setMsg({ ok: !/not linked/.test(q.get('sso_link')), text: q.get('sso_link') });
      window.history.replaceState(null, '', window.location.pathname);
      refresh();
    }
  }, []);

  if (!user) return null;
  if (user.source === 'sso') {
    return (
      <section className="panel">
        <h2>Second Step</h2>
        <p className="hint-text">This account signs in with single sign-on. The provider asks for its own second step.</p>
      </section>
    );
  }

  const fail = (fallback) => (err) => setMsg({ ok: false, text: serverError(err, fallback) });

  async function begin() {
    setMsg(null);
    try {
      setEnrol(await api.twoStepBegin());
      setCode('');
    } catch (err) { fail('Could not start.')(err); }
  }

  async function enable(e) {
    e.preventDefault();
    try {
      const r = await api.twoStepEnable(code);
      setEnrol(null);
      setCodes(r.backup_codes);
      setMsg({ ok: true, text: 'The second step is on.' });
      refresh();
    } catch (err) { fail('That code is not right.')(err); }
  }

  async function withProof(action, done) {
    try {
      const r = await action(proof.password, proof.code);
      setProof({ password: '', code: '' });
      done(r);
      refresh();
    } catch (err) { fail('The password or the code is not right.')(err); }
  }

  const proofFields = (
    <div className="form-grid">
      <label>Password
        <input type="password" autoComplete="current-password" value={proof.password} onChange={(e) => setProof({ ...proof, password: e.target.value })} />
      </label>
      <label>Authenticator code (or a backup code)
        <input autoComplete="one-time-code" spellCheck={false} value={proof.code} onChange={(e) => setProof({ ...proof, code: e.target.value })} />
      </label>
    </div>
  );

  const canLink = user.role === 'admin' && user.sso_enabled && user.session_kind === 'password';

  return (
    <section className="panel">
      <h2>Second Step</h2>
      <p className="hint-text">
        After your password, Card-Hub asks for a 6-digit code from an authenticator app on your phone
        (any TOTP app, for example 2FAS, Aegis, Google Authenticator or 1Password).
      </p>
      {msg && <p className={msg.ok ? 'hint-text' : 'error-text'}>{msg.text}</p>}
      {codes && <BackupCodes codes={codes} onDone={() => setCodes(null)} />}

      {!user.totp && !enrol && <button className="btn primary" type="button" onClick={begin}>Turn on the second step</button>}

      {!user.totp && enrol && (
        <form className="card-form" onSubmit={enable}>
          <p className="hint-text">Scan this code with the app, or type the key in. Then enter the code the app shows.</p>
          {enrol.qr && <div style={{ width: 220, background: '#fff', padding: 8 }} dangerouslySetInnerHTML={{ __html: enrol.qr }} />}
          <p className="hint-text">Key: <code style={{ userSelect: 'all' }}>{enrol.secret}</code></p>
          <label>Code from the app
            <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" inputMode="numeric" required />
          </label>
          <div className="cta-row">
            <button className="btn primary" type="submit">Turn on</button>
            <button className="btn" type="button" onClick={() => setEnrol(null)}>Cancel</button>
          </div>
        </form>
      )}

      {user.totp && (
        <div className="card-form">
          <p className="hint-text">The second step is on. Backup codes left: {user.backup_codes_left}.{user.backup_codes_left < 3 ? ' Make a new set soon.' : ''}</p>
          {proofFields}
          <div className="cta-row">
            <button className="btn" type="button" onClick={() => withProof(api.twoStepBackupCodes, (r) => { setCodes(r.backup_codes); setMsg({ ok: true, text: 'New backup codes made; the old ones no longer work.' }); })}>New backup codes</button>
            <button className="btn danger" type="button" onClick={() => withProof(api.twoStepDisable, () => setMsg({ ok: true, text: 'The second step is off.' }))}>Turn off</button>
          </div>
        </div>
      )}

      {user.role === 'admin' && user.sso_enabled && (
        <div className="card-form" style={{ marginTop: '1rem' }}>
          <h3>Single sign-on for this account</h3>
          {user.sso_bound
            ? <p className="hint-text">Linked: you can use "Sign in with single sign-on". Card-Hub still asks for its own second step afterwards, unless the server setting OIDC_PROVIDER_2FA is on.</p>
            : <p className="hint-text">Not linked. Linking needs the second step on, your password and a current authenticator code (not a backup code). You are then sent to the provider once to confirm.</p>}
          {!canLink && <p className="hint-text">Sign in with your password (not single sign-on) to change this.</p>}
          {canLink && user.totp && (
            <>
              {proofFields}
              {user.sso_bound
                ? <button className="btn danger" type="button" onClick={() => withProof(api.ssoUnlink, () => setMsg({ ok: true, text: 'Single sign-on is no longer linked.' }))}>Remove the link</button>
                : <button className="btn primary" type="button" onClick={() => withProof(api.ssoLink, (r) => { window.location.href = r.url; })}>Link single sign-on</button>}
            </>
          )}
        </div>
      )}
    </section>
  );
}
