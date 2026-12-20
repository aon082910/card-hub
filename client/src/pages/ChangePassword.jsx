import React, { useState } from 'react';
import { useAuth } from '../auth.jsx';
import { api } from '../api.js';

// Shown instead of the app while the account still has the default or an admin-set password.
// The server refuses every other API call until the password is changed.
export default function ChangePassword() {
  const { user, refresh, logout } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);
    if (newPassword !== confirmPassword) return setError('The new passwords do not match.');
    setBusy(true);
    try {
      await api.changePassword(currentPassword, newPassword);
      refresh();
    } catch (err) {
      // The server's message is plain English ("new password must be at least 8 characters", ...).
      const m = /"error":"([^"]+)"/.exec(err.message || '');
      setError(m ? m[1].charAt(0).toUpperCase() + m[1].slice(1) + '.' : 'Could not change the password.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-shell">
      <form className="login-card" onSubmit={handleSubmit}>
        <h1>Change password</h1>
        <p className="hint-text">
          Signed in as <strong>{user.username}</strong>. Choose a new password (at least 12 characters) before you continue.
        </p>
        {error && <p className="error-text">{error}</p>}
        <label>Current password
          <input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoFocus autoComplete="current-password" />
        </label>
        <label>New password
          <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" />
        </label>
        <label>Confirm new password
          <input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} autoComplete="new-password" />
        </label>
        <button className="btn primary" type="submit" disabled={busy}>{busy ? 'Saving...' : 'Change password'}</button>
        <button className="btn" type="button" onClick={logout}>Sign out</button>
      </form>
    </div>
  );
}
