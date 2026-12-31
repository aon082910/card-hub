const express = require('express');
const { db, logAudit } = require('../db');
const { parseQuantity, giveBack } = require('../lib/quantity');

const router = express.Router();

router.get('/', (req, res) => {
  const rows = db.prepare(`
    SELECT t.*, c.player_or_character, c.set_name, c.year
    FROM trades t JOIN cards c ON c.id = t.card_id
    WHERE c.user_id = ?
    ORDER BY t.trade_date DESC, t.id DESC
  `).all(req.session.userId);
  res.json(rows);
});

router.post('/', (req, res) => {
  const { card_id, direction, counterparty, value_estimate, trade_date, notes } = req.body;
  if (!card_id || !direction) return res.status(400).json({ error: 'card_id and direction required' });
  if (!['in', 'out'].includes(direction)) return res.status(400).json({ error: 'direction must be in or out' });
  const card = db.prepare('SELECT * FROM cards WHERE id = ? AND user_id = ?').get(card_id, req.session.userId);
  if (!card) return res.status(404).json({ error: 'card not found' });
  const quantity = parseQuantity(req.body.quantity === undefined ? 1 : req.body.quantity);
  if (!quantity) return res.status(400).json({ error: 'The quantity must be a whole number of at least 1.' });
  if (direction === 'out' && quantity > card.quantity) return res.status(400).json({ error: `You have ${card.quantity} of this card, so you cannot trade away ${quantity}.` });

  const info = db.transaction(() => {
    const added = db.prepare(`
      INSERT INTO trades (card_id, direction, counterparty, quantity, value_estimate, trade_date, notes)
      VALUES (@card_id, @direction, @counterparty, @quantity, @value_estimate, COALESCE(@trade_date, date('now')), @notes)
    `).run({ card_id, direction, counterparty, quantity, value_estimate, trade_date, notes });
    // 'out' reduces quantity owned (traded away); 'in' just logs how the card was acquired.
    if (direction === 'out') {
      db.prepare(`UPDATE cards SET quantity = ?, updated_at = datetime('now') WHERE id = ?`).run(card.quantity - quantity, card_id);
    }
    return added;
  })();

  logAudit({ userId: req.session.userId, action: 'create', entityType: 'trade', entityId: info.lastInsertRowid, details: `${direction} card #${card_id}` });
  res.status(201).json(db.prepare('SELECT * FROM trades WHERE id = ?').get(info.lastInsertRowid));
});

router.delete('/:id', (req, res) => {
  const owned = db.prepare(`
    SELECT t.id, t.card_id, t.direction, t.quantity FROM trades t JOIN cards c ON c.id = t.card_id WHERE t.id = ? AND c.user_id = ?
  `).get(req.params.id, req.session.userId);
  if (!owned) return res.status(404).json({ error: 'not found' });
  db.transaction(() => {
    db.prepare('DELETE FROM trades WHERE id = ?').run(owned.id);
    if (owned.direction === 'out') giveBack(owned.card_id, owned.quantity);
  })();
  res.status(204).end();
});

module.exports = router;
