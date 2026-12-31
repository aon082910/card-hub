const express = require('express');
const { db } = require('../db');
const { parseQuantity, giveBack } = require('../lib/quantity');

const router = express.Router();

router.get('/', (req, res) => {
  const rows = db.prepare(`
    SELECT s.*, c.player_or_character, c.team_or_set, c.set_name, c.year, c.category
    FROM sales s JOIN cards c ON c.id = s.card_id
    WHERE c.user_id = ?
    ORDER BY s.sale_date DESC, s.id DESC
  `).all(req.session.userId);
  res.json(rows);
});

router.post('/', (req, res) => {
  const { card_id, sale_price, fees = 0, shipping_cost = 0, platform, buyer, sale_date, notes } = req.body;
  if (!card_id || sale_price === undefined) return res.status(400).json({ error: 'card_id and sale_price required' });
  const card = db.prepare('SELECT * FROM cards WHERE id = ? AND user_id = ?').get(card_id, req.session.userId);
  if (!card) return res.status(404).json({ error: 'card not found' });
  const quantity_sold = parseQuantity(req.body.quantity_sold === undefined ? 1 : req.body.quantity_sold);
  if (!quantity_sold) return res.status(400).json({ error: 'The quantity sold must be a whole number of at least 1.' });
  if (quantity_sold > card.quantity) return res.status(400).json({ error: `You have ${card.quantity} of this card, so you cannot sell ${quantity_sold}.` });

  const info = db.transaction(() => {
    const added = db.prepare(`
      INSERT INTO sales (card_id, quantity_sold, sale_price, fees, shipping_cost, platform, buyer, sale_date, notes)
      VALUES (@card_id, @quantity_sold, @sale_price, @fees, @shipping_cost, @platform, @buyer, COALESCE(@sale_date, date('now')), @notes)
    `).run({ card_id, quantity_sold, sale_price, fees, shipping_cost, platform, buyer, sale_date, notes });
    const remaining = card.quantity - quantity_sold;
    db.prepare(`UPDATE cards SET quantity = ?, status = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(remaining, remaining === 0 ? 'sold' : card.status, card_id);
    return added;
  })();

  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json(sale);
});

router.delete('/:id', (req, res) => {
  const owned = db.prepare(`
    SELECT s.id, s.card_id, s.quantity_sold FROM sales s JOIN cards c ON c.id = s.card_id WHERE s.id = ? AND c.user_id = ?
  `).get(req.params.id, req.session.userId);
  if (!owned) return res.status(404).json({ error: 'not found' });
  db.transaction(() => {
    db.prepare('DELETE FROM sales WHERE id = ?').run(owned.id);
    giveBack(owned.card_id, owned.quantity_sold);
  })();
  res.status(204).end();
});

module.exports = router;
