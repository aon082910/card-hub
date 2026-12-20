const express = require('express');
const { db, logAudit } = require('../db');
const { signin } = require('../signin');

const router = express.Router();

// Personal, read-only API tokens (AoN Sign-In S-TOK-1): random 32 bytes with the "ch_" prefix, stored
// only as SHA-256, scoped to the user who made them and to /api/v1 (read-only), listed with their
// last-used time and revocable. The token is shown once, in the answer to POST; the list shows only
// its last 4 characters. Tokens made before this change (48 hex characters, no prefix) keep working.

router.get('/', (req, res) => {
  res.json(db.prepare('SELECT id, label, hint, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC, id DESC').all(req.session.userId));
});

router.post('/', (req, res) => {
  const token = signin.newToken('ch_');
  const label = typeof req.body?.label === 'string' && req.body.label.trim() ? req.body.label.trim().slice(0, 100) : null;
  const info = db.prepare('INSERT INTO api_tokens (user_id, token_hash, hint, label) VALUES (?, ?, ?, ?)')
    .run(req.session.userId, signin.hashToken(token), token.slice(-4), label);
  logAudit({ userId: req.session.userId, action: 'create', entityType: 'api_token', entityId: info.lastInsertRowid });
  const row = db.prepare('SELECT id, label, hint, created_at, last_used_at FROM api_tokens WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json({ ...row, token });
});

router.delete('/:id', (req, res) => {
  db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  logAudit({ userId: req.session.userId, action: 'delete', entityType: 'api_token', entityId: Number(req.params.id) });
  res.status(204).end();
});

module.exports = router;
