// GET /api/optout-status
// Tells the page whether mailing is switched on, and whether it is in test mode.
const { keys, send, PRICE_CENTS } = require('./_lib/optout');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
  const k = keys();
  return send(res, 200, { ready: k.ready, mode: k.mode, price_cents: PRICE_CENTS });
};
