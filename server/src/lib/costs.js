// SQL pieces for the purchase cost of a part of a card line (cards must be aliased as "c").
//
// cards.cost_basis is the cost of the whole line as it was bought, while cards.quantity goes down with every sale
// and outgoing trade. So the cost of one copy is cost_basis divided by all copies the line ever had: the ones
// left, sold and traded away.
const UNITS = `(MAX(c.quantity, 0)
  + COALESCE((SELECT SUM(us.quantity_sold) FROM sales us WHERE us.card_id = c.id AND us.quantity_sold > 0), 0)
  + COALESCE((SELECT SUM(ut.quantity) FROM trades ut WHERE ut.card_id = c.id AND ut.direction = 'out' AND ut.quantity > 0), 0))`;

// The cost of the copies still owned. A line that never had a copy keeps its whole cost.
const REMAINING_COST = `(CASE WHEN ${UNITS} > 0 THEN c.cost_basis * 1.0 * MAX(c.quantity, 0) / ${UNITS} ELSE c.cost_basis END)`;

// The cost of the copies of one sale (sales aliased as "s").
const SOLD_COST = `(c.cost_basis * 1.0 * MAX(s.quantity_sold, 0) / ${UNITS})`;

module.exports = { REMAINING_COST, SOLD_COST };
