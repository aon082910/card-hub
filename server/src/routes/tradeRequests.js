const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { db, IMAGES_DIR, logAudit } = require('../db');

const router = express.Router();

function areFriends(a, b) {
  const f = db.prepare(`
    SELECT status FROM friendships
    WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)
  `).get(a, b, b, a);
  return !!f && f.status === 'accepted';
}

function cardsByIds(ids) {
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  return db.prepare(`SELECT id, player_or_character, set_name, card_number, user_id FROM cards WHERE id IN (${placeholders})`).all(...ids);
}

function hydrate(tr) {
  return {
    ...tr,
    offered_cards: cardsByIds(JSON.parse(tr.offered_card_ids || '[]')),
    requested_cards: cardsByIds(JSON.parse(tr.requested_card_ids || '[]')),
  };
}

router.get('/', (req, res) => {
  const me = req.session.userId;
  const rows = db.prepare(`
    SELECT tr.*, ru.username as requester_username, au.username as recipient_username
    FROM trade_requests tr
    JOIN users ru ON ru.id = tr.requester_id
    JOIN users au ON au.id = tr.recipient_id
    WHERE tr.requester_id = ? OR tr.recipient_id = ?
    ORDER BY tr.created_at DESC
  `).all(me, me);
  res.json(rows.map(hydrate));
});

router.post('/', (req, res) => {
  const me = req.session.userId;
  const { recipientId, offered_card_ids = [], requested_card_ids = [], notes } = req.body;
  const recipient = Number(recipientId);
  if (!recipient) return res.status(400).json({ error: 'recipientId required' });
  if (!areFriends(me, recipient)) return res.status(403).json({ error: 'You can only propose trades with friends.' });
  if (!offered_card_ids.length && !requested_card_ids.length) return res.status(400).json({ error: 'Offer or request at least one card.' });

  const offeredOwned = offered_card_ids.length
    ? db.prepare(`SELECT id FROM cards WHERE id IN (${offered_card_ids.map(() => '?').join(',')}) AND user_id = ?`).all(...offered_card_ids, me)
    : [];
  if (offeredOwned.length !== offered_card_ids.length) return res.status(400).json({ error: 'One or more offered cards are not yours.' });

  const requestedOwned = requested_card_ids.length
    ? db.prepare(`SELECT id FROM cards WHERE id IN (${requested_card_ids.map(() => '?').join(',')}) AND user_id = ?`).all(...requested_card_ids, recipient)
    : [];
  if (requestedOwned.length !== requested_card_ids.length) return res.status(400).json({ error: "One or more requested cards aren't theirs." });

  const info = db.prepare(`
    INSERT INTO trade_requests (requester_id, recipient_id, offered_card_ids, requested_card_ids, notes)
    VALUES (?, ?, ?, ?, ?)
  `).run(me, recipient, JSON.stringify(offered_card_ids), JSON.stringify(requested_card_ids), notes || null);

  db.prepare('INSERT INTO messages (sender_id, recipient_id, body, trade_request_id) VALUES (?, ?, ?, ?)')
    .run(me, recipient, notes && notes.trim() ? notes.trim() : 'Proposed a trade.', info.lastInsertRowid);

  logAudit({ userId: me, action: 'create', entityType: 'trade_request', entityId: info.lastInsertRowid });
  res.status(201).json(hydrate(db.prepare('SELECT * FROM trade_requests WHERE id = ?').get(info.lastInsertRowid)));
});

router.post('/:id/accept', (req, res) => {
  const tr = db.prepare(`SELECT * FROM trade_requests WHERE id = ? AND recipient_id = ? AND status = 'pending'`).get(req.params.id, req.session.userId);
  if (!tr) return res.status(404).json({ error: 'not found' });
  db.prepare(`UPDATE trade_requests SET status = 'accepted', responded_at = datetime('now') WHERE id = ?`).run(tr.id);
  res.json(hydrate(db.prepare('SELECT * FROM trade_requests WHERE id = ?').get(tr.id)));
});

router.post('/:id/decline', (req, res) => {
  const tr = db.prepare(`SELECT * FROM trade_requests WHERE id = ? AND recipient_id = ? AND status = 'pending'`).get(req.params.id, req.session.userId);
  if (!tr) return res.status(404).json({ error: 'not found' });
  db.prepare(`UPDATE trade_requests SET status = 'declined', responded_at = datetime('now') WHERE id = ?`).run(tr.id);
  res.json(hydrate(db.prepare('SELECT * FROM trade_requests WHERE id = ?').get(tr.id)));
});

router.post('/:id/cancel', (req, res) => {
  const tr = db.prepare(`
    SELECT * FROM trade_requests WHERE id = ? AND requester_id = ? AND status IN ('pending', 'accepted')
  `).get(req.params.id, req.session.userId);
  if (!tr) return res.status(404).json({ error: 'not found' });
  db.prepare(`UPDATE trade_requests SET status = 'cancelled', responded_at = datetime('now') WHERE id = ?`).run(tr.id);
  res.json(hydrate(db.prepare('SELECT * FROM trade_requests WHERE id = ?').get(tr.id)));
});

// What the new owner gets of a card: what it is and its market value. Cost, notes, tags, storage, purchase and
// consignment details, and the sales and trade history, are the giver's own and stay with the giver.
const COPIED_FIELDS = ['category', 'sport_or_game', 'player_or_character', 'team_or_set', 'set_name', 'year', 'manufacturer',
  'card_number', 'parallel_variant', 'rarity', 'is_graded', 'grading_company', 'grade', 'cert_number', 'raw_condition',
  'serial_number', 'print_run', 'current_value'].join(', ');

// Moves one copy of a card to another account, as a new card there. The giver's line gets one copy smaller and an
// outgoing trade in its history. newFiles collects the image files made, for clean-up when the trade fails.
function handOver(cardId, from, to, newFiles) {
  const card = db.prepare('SELECT id, quantity, status, player_or_character, set_name FROM cards WHERE id = ? AND user_id = ?').get(cardId, from.id);
  if (!card || card.quantity < 1 || card.status === 'sold') {
    const name = (card && (card.player_or_character || card.set_name)) || `Card #${cardId}`;
    throw Object.assign(new Error(`${name} is no longer in the collection of ${from.username}, so nothing was moved.`), { status: 409 });
  }
  const copyId = db.prepare(`INSERT INTO cards (user_id, quantity, ${COPIED_FIELDS}) SELECT ?, 1, ${COPIED_FIELDS} FROM cards WHERE id = ?`)
    .run(to.id, card.id).lastInsertRowid;
  // Own image files: deleting a card deletes its files, which must not take the other owner's images away.
  for (const img of db.prepare('SELECT filename, side FROM card_images WHERE card_id = ? ORDER BY id').all(card.id)) {
    const source = path.join(IMAGES_DIR, img.filename);
    if (!fs.existsSync(source)) continue;
    const filename = `${Date.now()}-${crypto.randomBytes(12).toString('hex')}${path.extname(img.filename)}`;
    newFiles.push(path.join(IMAGES_DIR, filename));
    fs.copyFileSync(source, path.join(IMAGES_DIR, filename));
    db.prepare('INSERT INTO card_images (card_id, filename, side) VALUES (?, ?, ?)').run(copyId, filename, img.side);
  }
  db.prepare("INSERT INTO trades (card_id, direction, counterparty, quantity) VALUES (?, 'out', ?, 1)").run(card.id, to.username);
  // The last copy left: "sold" is the status that takes a card out of the collection, share and friend lists.
  db.prepare(`
    UPDATE cards SET quantity = quantity - 1, updated_at = datetime('now'),
      status = CASE WHEN quantity = 1 THEN 'sold' ELSE status END, for_trade = CASE WHEN quantity = 1 THEN 0 ELSE for_trade END
    WHERE id = ?
  `).run(card.id);
}

// Both parties agreed in real life (cards mailed, handed over, etc.) - this is the step that
// actually moves the agreed cards between the two collections: one copy of each card on the list.
router.post('/:id/complete', (req, res) => {
  const me = req.session.userId;
  const tr = db.prepare(`
    SELECT * FROM trade_requests WHERE id = ? AND (requester_id = ? OR recipient_id = ?) AND status = 'accepted'
  `).get(req.params.id, me, me);
  if (!tr) return res.status(404).json({ error: 'not found, or not yet accepted' });

  const offeredIds = JSON.parse(tr.offered_card_ids || '[]');
  const requestedIds = JSON.parse(tr.requested_card_ids || '[]');

  const user = db.prepare('SELECT id, username FROM users WHERE id = ?');
  const requester = user.get(tr.requester_id);
  const recipient = user.get(tr.recipient_id);
  const newFiles = [];

  const tx = db.transaction(() => {
    for (const id of offeredIds) handOver(id, requester, recipient, newFiles);
    for (const id of requestedIds) handOver(id, recipient, requester, newFiles);
    db.prepare(`UPDATE trade_requests SET status = 'completed', completed_at = datetime('now') WHERE id = ?`).run(tr.id);
  });
  try {
    tx();
  } catch (e) {
    for (const file of newFiles) fs.rmSync(file, { force: true });
    if (e.status) return res.status(e.status).json({ error: e.message });
    throw e;
  }

  logAudit({ userId: me, action: 'update', entityType: 'trade_request', entityId: tr.id, details: 'completed - cards transferred' });
  res.json(hydrate(db.prepare('SELECT * FROM trade_requests WHERE id = ?').get(tr.id)));
});

module.exports = router;
