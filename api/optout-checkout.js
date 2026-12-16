// POST /api/optout-checkout
// Creates a Stripe Checkout Session that only places a hold on the card.
// The card is charged later, by /api/optout-send, once Lob has accepted the letter.
const { keys, validateFrom, stripe, siteOrigin, readBody, send, PRICE_CENTS, PRODUCT } = require('./_lib/optout');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  const k = keys();
  if (!k.ready) return send(res, 503, { error: 'Mailing is not switched on yet.' });

  const body = readBody(req);
  if (!body) return send(res, 400, { error: 'Invalid request.' });
  const from = validateFrom(body.from);
  if (!from.ok) return send(res, 400, { error: from.error });
  if (body.authorized !== true) return send(res, 400, { error: 'Please confirm that we may mail the form for you.' });

  const origin = siteOrigin(req);
  const page = `${origin}/tools/permanent-opt-out/`;
  const a = from.address;
  const session = await stripe('POST', '/checkout/sessions', {
    mode: 'payment',
    payment_method_types: ['card'],
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: PRICE_CENTS,
        product_data: { name: 'Permanent opt-out form: printing and First-Class postage' },
      },
    }],
    payment_intent_data: {
      capture_method: 'manual',
      description: 'HowToStopJunkMail.org: mail Permanent Opt-Out Election form',
      metadata: { product: PRODUCT },
    },
    metadata: {
      product: PRODUCT,
      from_name: a.name, from_line1: a.line1, from_line2: a.line2,
      from_city: a.city, from_state: a.state, from_zip: a.zip,
    },
    success_url: `${page}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${page}?canceled=1`,
  });

  if (!session.ok || !session.data || !session.data.url) {
    console.error('optout-checkout: Stripe error', session.status, session.data && session.data.error && session.data.error.message);
    return send(res, 502, { error: 'We could not start the payment. Nothing was charged. Please try again.' });
  }
  return send(res, 200, { url: session.data.url, mode: k.mode });
};
