const { db } = require('../db');

// A quantity from a request (the forms send text): a whole number from 1, or null.
function parseQuantity(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Gives copies back to a card when the sale or outgoing trade that took them is deleted. A card that was "sold"
// because its last copy left is owned again.
function giveBack(cardId, quantity) {
  const card = db.prepare('SELECT quantity, status FROM cards WHERE id = ?').get(cardId);
  const total = Math.max(0, card.quantity + quantity);
  const status = card.status === 'sold' && card.quantity <= 0 && total > 0 ? 'owned' : card.status;
  db.prepare(`UPDATE cards SET quantity = ?, status = ?, updated_at = datetime('now') WHERE id = ?`).run(total, status, cardId);
}

module.exports = { parseQuantity, giveBack };
