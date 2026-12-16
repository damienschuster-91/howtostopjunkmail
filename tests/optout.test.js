// Run with: node --test tests/
// Exercises the permanent opt-out functions against fake Stripe and Lob servers.
const test = require('node:test');
const assert = require('node:assert');

const SESSION = 'cs_test_a1B2c3D4e5F6g7H8';
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(400, 0x20)]).toString('base64');

function makeWorld(over = {}) {
  const w = {
    calls: [],
    pi: { id: 'pi_123', status: 'requires_capture', metadata: {}, ...(over.pi || {}) },
    session: {
      id: SESSION, mode: 'payment', status: 'complete', amount_total: 399, currency: 'usd', livemode: false,
      metadata: { product: 'permanent-opt-out', from_name: 'Jane Smith', from_line1: '123 Main St', from_city: 'Springfield', from_state: 'IL', from_zip: '62701' },
      ...(over.session || {}),
    },
    lob: over.lob || { status: 200, body: { id: 'ltr_abc', expected_delivery_date: '2026-12-24' } },
    captureFails: Boolean(over.captureFails),
    lobCancelOk: over.lobCancelOk !== false,
    lobThrows: Boolean(over.lobThrows),
  };
  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    w.calls.push({ method, url: String(url), headers: init.headers || {}, body: init.body });
    const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    url = String(url);
    if (url.startsWith('https://api.stripe.com/v1/checkout/sessions/')) return json(200, { ...w.session, payment_intent: w.pi });
    if (url === 'https://api.stripe.com/v1/checkout/sessions' && method === 'POST') return json(200, { id: SESSION, url: 'https://checkout.stripe.com/c/pay/x' });
    if (url.endsWith('/capture')) {
      if (w.captureFails) return json(402, { error: { message: 'card_declined' } });
      w.pi.status = 'succeeded'; return json(200, w.pi);
    }
    if (url.endsWith('/cancel')) { w.pi.status = 'canceled'; return json(200, w.pi); }
    if (url.startsWith('https://api.stripe.com/v1/payment_intents/') && method === 'POST') {
      const p = new URLSearchParams(init.body);
      for (const [k, v] of p) { const m = k.match(/^metadata\[(.+)\]$/); if (m) { if (v === '') delete w.pi.metadata[m[1]]; else w.pi.metadata[m[1]] = v; } }
      return json(200, w.pi);
    }
    if (url === 'https://api.lob.com/v1/letters' && method === 'POST') {
      if (w.lobThrows) throw new Error('network down');
      return json(w.lob.status, w.lob.body);
    }
    if (url.startsWith('https://api.lob.com/v1/letters/') && method === 'DELETE') return json(w.lobCancelOk ? 200 : 422, {});
    throw new Error('unexpected fetch ' + method + ' ' + url);
  };
  return w;
}

function call(handler, { method = 'POST', body, headers = { host: 'howtostopjunkmail.org' } } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(text) { resolve({ status: this.statusCode, body: JSON.parse(text) }); },
    };
    handler({ method, body, headers }, res);
  });
}

function fresh(name) { delete require.cache[require.resolve(name)]; delete require.cache[require.resolve('../api/_lib/optout')]; return require(name); }
function env(stripe, lob) { process.env.STRIPE_SECRET_KEY = stripe; process.env.LOB_API_KEY = lob; }
const count = (w, re, method) => w.calls.filter(c => re.test(c.url) && (!method || c.method === method)).length;

test('status: not ready without keys, or when modes differ', async () => {
  makeWorld();
  env('', '');
  assert.deepStrictEqual((await call(fresh('../api/optout-status'), { method: 'GET' })).body.ready, false);
  env('sk_live_x', 'test_y');
  assert.deepStrictEqual((await call(fresh('../api/optout-status'), { method: 'GET' })).body.ready, false);
  env('sk_test_x', 'test_pub_y');
  assert.deepStrictEqual((await call(fresh('../api/optout-status'), { method: 'GET' })).body.ready, false);
  env('sk_test_x', 'test_y');
  assert.deepStrictEqual((await call(fresh('../api/optout-status'), { method: 'GET' })).body, { ready: true, mode: 'test', price_cents: 399 });
});

test('checkout: refuses when keys are missing', async () => {
  const w = makeWorld(); env('', '');
  const r = await call(fresh('../api/optout-checkout'), { body: {} });
  assert.strictEqual(r.status, 503); assert.strictEqual(w.calls.length, 0);
});

test('checkout: validates the return address and the authorization', async () => {
  const w = makeWorld(); env('sk_test_x', 'test_y');
  const h = fresh('../api/optout-checkout');
  const good = { name: 'Jane Smith', line1: '123 Main St', city: 'Springfield', state: 'il', zip: '62701' };
  assert.strictEqual((await call(h, { body: { from: { ...good, zip: '6270' }, authorized: true } })).status, 400);
  assert.strictEqual((await call(h, { body: { from: { ...good, state: 'ZZ' }, authorized: true } })).status, 400);
  assert.strictEqual((await call(h, { body: { from: good } })).status, 400);
  assert.strictEqual(w.calls.length, 0);
});

test('checkout: creates a $3.99 session that only holds the card', async () => {
  const w = makeWorld(); env('sk_test_x', 'test_y');
  const r = await call(fresh('../api/optout-checkout'), { body: { authorized: true, from: { name: 'Jane Smith', line1: '123 Main St', line2: 'Apt 4', city: 'Springfield', state: 'IL', zip: '62701' } } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.url, 'https://checkout.stripe.com/c/pay/x');
  const p = new URLSearchParams(w.calls[0].body);
  assert.strictEqual(p.get('mode'), 'payment');
  assert.strictEqual(p.get('payment_intent_data[capture_method]'), 'manual');
  assert.strictEqual(p.get('line_items[0][price_data][unit_amount]'), '399');
  assert.strictEqual(p.get('line_items[0][price_data][currency]'), 'usd');
  assert.strictEqual(p.get('line_items[0][quantity]'), '1');
  assert.strictEqual(p.get('payment_method_types[0]'), 'card');
  assert.strictEqual(p.get('metadata[from_zip]'), '62701');
  assert.strictEqual(p.get('success_url'), 'https://howtostopjunkmail.org/tools/permanent-opt-out/?session_id={CHECKOUT_SESSION_ID}');
  assert.strictEqual(w.calls[0].headers.Authorization, 'Bearer sk_test_x');
});

test('checkout: an unknown host falls back to the real site', async () => {
  const w = makeWorld(); env('sk_test_x', 'test_y');
  await call(fresh('../api/optout-checkout'), { headers: { host: 'evil.example.com' }, body: { authorized: true, from: { name: 'Jane Smith', line1: '123 Main St', city: 'Springfield', state: 'IL', zip: '62701' } } });
  assert.ok(new URLSearchParams(w.calls[0].body).get('success_url').startsWith('https://howtostopjunkmail.org/'));
});

test('send: happy path mails once, then charges', async () => {
  const w = makeWorld(); env('sk_test_x', 'test_y');
  const r = await call(fresh('../api/optout-send'), { body: { session_id: SESSION, pdf_base64: PDF } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true, mode: 'test', letter_id: 'ltr_abc', expected_delivery_date: '2026-12-24' });
  const order = w.calls.map(c => c.url.replace(/^https:\/\/api\.(stripe|lob)\.com\/v1/, '$1:'));
  assert.ok(order.indexOf('lob:/letters') < order.findIndex(u => u.endsWith('/capture')), 'Lob must accept before capture');
  const lob = w.calls.find(c => c.url === 'https://api.lob.com/v1/letters');
  assert.strictEqual(lob.headers['Idempotency-Key'], SESSION);
  assert.strictEqual(lob.headers.Authorization, 'Basic ' + Buffer.from('test_y:').toString('base64'));
  assert.strictEqual(lob.body.get('to[address_line1]'), 'P.O. Box 530200');
  assert.strictEqual(lob.body.get('to[address_zip]'), '30353');
  assert.strictEqual(lob.body.get('from[name]'), 'Jane Smith');
  assert.strictEqual(lob.body.get('address_placement'), 'insert_blank_page');
  assert.strictEqual(lob.body.get('use_type'), 'operational');
  assert.strictEqual(lob.body.get('color'), 'false');
  assert.strictEqual(lob.body.get('double_sided'), 'false');
  assert.strictEqual(lob.body.get('file').type, 'application/pdf');
  assert.strictEqual(w.pi.status, 'succeeded');
  assert.strictEqual(w.pi.metadata.lob_letter_id, 'ltr_abc');
});

test('send: a repeat request returns the same confirmation and mails nothing new', async () => {
  const w = makeWorld(); env('sk_test_x', 'test_y');
  const h = fresh('../api/optout-send');
  await call(h, { body: { session_id: SESSION, pdf_base64: PDF } });
  const r2 = await call(h, { body: { session_id: SESSION } });
  assert.strictEqual(r2.status, 200); assert.strictEqual(r2.body.letter_id, 'ltr_abc');
  assert.strictEqual(count(w, /lob\.com\/v1\/letters$/, 'POST'), 1);
  assert.strictEqual(count(w, /\/capture$/), 1);
});

test('send: Lob rejects the letter, so the hold is released and nothing is charged', async () => {
  const w = makeWorld({ lob: { status: 422, body: { error: { message: 'file must be 8.5x11' } } } }); env('sk_test_x', 'test_y');
  const r = await call(fresh('../api/optout-send'), { body: { session_id: SESSION, pdf_base64: PDF } });
  assert.strictEqual(r.status, 422); assert.strictEqual(r.body.restart, true);
  assert.strictEqual(w.pi.status, 'canceled'); assert.strictEqual(count(w, /\/capture$/), 0);
});

test('send: Lob outage keeps the hold so the customer can retry; no charge', async () => {
  for (const over of [{ lob: { status: 503, body: {} } }, { lobThrows: true }]) {
    const w = makeWorld(over); env('sk_test_x', 'test_y');
    const r = await call(fresh('../api/optout-send'), { body: { session_id: SESSION, pdf_base64: PDF } });
    assert.strictEqual(r.status, 502); assert.strictEqual(r.body.retry, true);
    assert.strictEqual(w.pi.status, 'requires_capture'); assert.strictEqual(count(w, /\/capture$/), 0);
  }
});

test('send: capture fails, so the letter is canceled and the hold released', async () => {
  const w = makeWorld({ captureFails: true }); env('sk_test_x', 'test_y');
  const r = await call(fresh('../api/optout-send'), { body: { session_id: SESSION, pdf_base64: PDF } });
  assert.strictEqual(r.status, 502);
  assert.strictEqual(count(w, /lob\.com\/v1\/letters\/ltr_abc$/, 'DELETE'), 1);
  assert.strictEqual(w.pi.status, 'canceled'); assert.strictEqual(w.pi.metadata.lob_letter_id, undefined);
});

test('send: rejects payments that are not ours, not complete, or not held', async () => {
  env('sk_test_x', 'test_y');
  const cases = [
    [{ session: { amount_total: 100 } }, 400],
    [{ session: { metadata: { product: 'something-else' } } }, 400],
    [{ session: { livemode: true } }, 400],
    [{ session: { status: 'open' } }, 409],
    [{ pi: { status: 'canceled' } }, 409],
    [{ pi: { status: 'requires_payment_method' } }, 409],
  ];
  for (const [over, status] of cases) {
    const w = makeWorld(over);
    const r = await call(fresh('../api/optout-send'), { body: { session_id: SESSION, pdf_base64: PDF } });
    assert.strictEqual(r.status, status, JSON.stringify(over));
    assert.strictEqual(count(w, /lob\.com/), 0); assert.strictEqual(count(w, /\/capture$/), 0);
  }
});

test('send: rejects bad input before touching Lob', async () => {
  env('sk_test_x', 'test_y');
  const h = fresh('../api/optout-send');
  let w = makeWorld();
  assert.strictEqual((await call(h, { body: { session_id: 'nope', pdf_base64: PDF } })).status, 400);
  assert.strictEqual(w.calls.length, 0);
  w = makeWorld();
  assert.strictEqual((await call(h, { body: { session_id: SESSION, pdf_base64: Buffer.from('hello this is not a pdf'.repeat(20)).toString('base64') } })).status, 400);
  w = makeWorld();
  const r = await call(h, { body: { session_id: SESSION } });
  assert.strictEqual(r.status, 400); assert.strictEqual(r.body.needs_form, true);
  w = makeWorld();
  const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(3 * 1024 * 1024 + 10, 0x20)]).toString('base64');
  assert.strictEqual((await call(h, { body: { session_id: SESSION, pdf_base64: big } })).status, 400);
  assert.strictEqual(count(w, /lob\.com/), 0);
  assert.strictEqual(w.pi.status, 'requires_capture');
});

test('send: refuses when keys are missing', async () => {
  const w = makeWorld(); env('', '');
  assert.strictEqual((await call(fresh('../api/optout-send'), { body: { session_id: SESSION, pdf_base64: PDF } })).status, 503);
  assert.strictEqual(w.calls.length, 0);
});
