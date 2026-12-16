// POST /api/optout-send  { session_id, pdf_base64 }
// 1. Confirms the Stripe session belongs to this tool and the card hold is in place.
// 2. Sends the signed form to Lob for printing and mailing.
// 3. Only then captures the $3.99. If Lob rejects the letter, the hold is released.
const {
  keys, stripe, lobCreateLetter, lobCancelLetter, readBody, send,
  PRICE_CENTS, PRODUCT, MAX_PDF_BYTES,
} = require('./_lib/optout');

function confirmation(pi, mode) {
  return {
    ok: true,
    mode,
    letter_id: pi.metadata.lob_letter_id,
    expected_delivery_date: pi.metadata.lob_expected_delivery || null,
  };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  const k = keys();
  if (!k.ready) return send(res, 503, { error: 'Mailing is not switched on yet.' });

  const body = readBody(req);
  const sessionId = body && typeof body.session_id === 'string' ? body.session_id : '';
  if (!/^cs_(test|live)_[A-Za-z0-9]{10,}$/.test(sessionId)) return send(res, 400, { error: 'Invalid payment reference.' });

  // --- 1. The payment
  const s = await stripe('GET', `/checkout/sessions/${sessionId}`, { expand: ['payment_intent'] });
  if (!s.ok || !s.data) return send(res, 404, { error: 'We could not find that payment.' });
  const session = s.data;
  const pi = session.payment_intent;
  const valid = session.mode === 'payment'
    && session.metadata && session.metadata.product === PRODUCT
    && session.amount_total === PRICE_CENTS
    && session.currency === 'usd'
    && session.livemode === (k.mode === 'live')
    && pi && typeof pi === 'object';
  if (!valid) return send(res, 400, { error: 'That payment is not for this service.' });
  if (session.status !== 'complete') return send(res, 409, { error: 'The payment was not completed. Nothing was charged.' });

  // Already mailed for this payment: return the same confirmation, never a second letter.
  if (pi.metadata && pi.metadata.lob_letter_id && (pi.status === 'succeeded' || pi.status === 'requires_capture')) {
    if (pi.status === 'requires_capture') {
      const cap = await stripe('POST', `/payment_intents/${pi.id}/capture`, null, { idempotencyKey: `capture-${pi.id}` });
      if (!cap.ok) return send(res, 502, { error: 'Your form is being mailed, but we could not finish the payment. You have not been charged.' });
    }
    return send(res, 200, confirmation(pi, k.mode));
  }
  if (pi.status === 'canceled') return send(res, 409, { error: 'This payment was released and nothing was charged. Please start again.', restart: true });
  if (pi.status !== 'requires_capture') return send(res, 409, { error: 'The payment is not ready. Nothing was charged.' });

  // --- 2. The form
  const b64 = body && typeof body.pdf_base64 === 'string' ? body.pdf_base64 : '';
  if (!b64) return send(res, 400, { error: 'The signed form is missing. Please upload it again.', needs_form: true });
  let pdf;
  try { pdf = Buffer.from(b64, 'base64'); } catch (e) { pdf = null; }
  if (!pdf || pdf.length < 200 || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return send(res, 400, { error: 'That file is not a readable PDF. Please upload the form again.', needs_form: true });
  }
  if (pdf.length > MAX_PDF_BYTES) return send(res, 400, { error: 'That file is too large. Please upload a smaller copy of the form.', needs_form: true });

  const m = session.metadata;
  const from = { name: m.from_name, line1: m.from_line1, line2: m.from_line2 || '', city: m.from_city, state: m.from_state, zip: m.from_zip };

  // --- 3. Lob prints and mails it
  let lob;
  try {
    lob = await lobCreateLetter({ pdf, from, sessionId });
  } catch (e) {
    console.error('optout-send: Lob network error', e && e.message);
    return send(res, 502, { error: 'The mailing service did not respond. You have not been charged. Please try again.', retry: true });
  }
  if (!lob.ok || !lob.data || !lob.data.id) {
    const msg = lob.data && lob.data.error && lob.data.error.message;
    console.error('optout-send: Lob rejected letter', lob.status, msg);
    if (lob.status >= 500 || lob.status === 429) {
      return send(res, 502, { error: 'The mailing service is having trouble. You have not been charged. Please try again.', retry: true });
    }
    // The letter cannot be sent as submitted, so release the hold on the card.
    await stripe('POST', `/payment_intents/${pi.id}/cancel`, null, { idempotencyKey: `cancel-${pi.id}` });
    return send(res, 422, {
      error: `The mailing service could not accept this letter${msg ? `: ${String(msg).slice(0, 200)}` : '.'} Your card was not charged.`,
      restart: true,
    });
  }
  const letterId = String(lob.data.id);
  const eta = lob.data.expected_delivery_date ? String(lob.data.expected_delivery_date).slice(0, 10) : '';

  // --- 4. Record the letter on the payment, then take the money
  const meta = await stripe('POST', `/payment_intents/${pi.id}`, { metadata: { lob_letter_id: letterId, lob_expected_delivery: eta } });
  const cap = await stripe('POST', `/payment_intents/${pi.id}/capture`, null, { idempotencyKey: `capture-${pi.id}` });
  if (!cap.ok) {
    console.error('optout-send: capture failed', cap.status, cap.data && cap.data.error && cap.data.error.message);
    const canceled = await lobCancelLetter(letterId);
    if (canceled) {
      await stripe('POST', `/payment_intents/${pi.id}`, { metadata: { lob_letter_id: '', lob_expected_delivery: '' } });
      await stripe('POST', `/payment_intents/${pi.id}/cancel`, null, { idempotencyKey: `cancel-${pi.id}` });
      return send(res, 502, { error: 'We could not complete the payment, so the letter was not sent and your card was not charged. Please start again.', restart: true });
    }
    // The letter is going out but the charge did not go through. The customer is not charged.
    console.error('optout-send: letter', letterId, 'mailed without payment for session', sessionId);
  }
  if (!meta.ok) console.error('optout-send: could not record letter on payment', letterId, sessionId);

  return send(res, 200, { ok: true, mode: k.mode, letter_id: letterId, expected_delivery_date: eta || null });
};
