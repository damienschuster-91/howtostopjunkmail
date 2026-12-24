// Shared helpers for the permanent opt-out mailing tool.
// No npm dependencies: Stripe and Lob are called over HTTPS with fetch.

const PRICE_CENTS = 399;
const PRODUCT = 'permanent-opt-out';
const MAX_PDF_BYTES = 3 * 1024 * 1024;

// Where every Permanent Opt-Out Election form is mailed.
const TO_ADDRESS = {
  name: 'Opt-Out Department',
  address_line1: 'P.O. Box 530200',
  address_city: 'Atlanta',
  address_state: 'GA',
  address_zip: '30353',
};

const STATES = new Set(('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY').split(' '));

function keys() {
  const stripe = (process.env.STRIPE_SECRET_KEY || '').trim();
  const lob = (process.env.LOB_API_KEY || '').trim();
  const stripeMode = stripe.startsWith('sk_live_') || stripe.startsWith('rk_live_') ? 'live'
    : stripe.startsWith('sk_test_') || stripe.startsWith('rk_test_') ? 'test' : null;
  const lobMode = lob.startsWith('live_') && !lob.startsWith('live_pub') ? 'live'
    : lob.startsWith('test_') && !lob.startsWith('test_pub') ? 'test' : null;
  // Both keys must exist and be in the same mode, so a live charge can never pair with a test letter.
  const ready = Boolean(stripeMode && lobMode && stripeMode === lobMode);
  return { stripe, lob, ready, mode: ready ? stripeMode : null };
}

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Returns { ok, address } or { ok: false, error }.
function validateFrom(input) {
  const f = input && typeof input === 'object' ? input : {};
  const address = {
    name: cleanText(f.name, 40),
    line1: cleanText(f.line1, 64),
    line2: cleanText(f.line2, 64),
    city: cleanText(f.city, 200),
    state: cleanText(f.state, 2).toUpperCase(),
    zip: cleanText(f.zip, 10),
  };
  if (address.name.length < 2) return { ok: false, error: 'Enter your full name.' };
  if (address.line1.length < 3) return { ok: false, error: 'Enter your street address.' };
  if (address.city.length < 2) return { ok: false, error: 'Enter your city.' };
  if (!STATES.has(address.state)) return { ok: false, error: 'Choose your state.' };
  if (!/^\d{5}(-\d{4})?$/.test(address.zip)) return { ok: false, error: 'Enter a 5-digit ZIP code.' };
  return { ok: true, address };
}

// application/x-www-form-urlencoded with Stripe-style bracket keys.
function formEncode(obj, prefix, out) {
  out = out || [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item && typeof item === 'object') formEncode(item, `${key}[${i}]`, out);
        else out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`);
      });
    } else if (typeof v === 'object') {
      formEncode(v, key, out);
    } else {
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return prefix ? out : out.join('&');
}

async function stripe(method, path, params, opts) {
  const { stripe: key } = keys();
  const headers = { Authorization: `Bearer ${key}` };
  if (opts && opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  let url = `https://api.stripe.com/v1${path}`;
  const init = { method, headers };
  if (params && method === 'GET') url += `?${formEncode(params)}`;
  else if (params) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = formEncode(params);
  }
  const res = await fetch(url, init);
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON body */ }
  return { ok: res.ok, status: res.status, data };
}

function lobAuth() {
  return `Basic ${Buffer.from(`${keys().lob}:`).toString('base64')}`;
}

async function lobCreateLetter({ pdf, from, sessionId }) {
  const form = new FormData();
  for (const [k, v] of Object.entries(TO_ADDRESS)) form.append(`to[${k}]`, v);
  form.append('from[name]', from.name);
  form.append('from[address_line1]', from.line1);
  if (from.line2) form.append('from[address_line2]', from.line2);
  form.append('from[address_city]', from.city);
  form.append('from[address_state]', from.state);
  form.append('from[address_zip]', from.zip);
  form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'permanent-opt-out-form.pdf');
  form.append('color', 'false');
  form.append('double_sided', 'false');
  form.append('address_placement', 'insert_blank_page');
  form.append('mail_type', 'usps_first_class');
  form.append('use_type', 'operational');
  form.append('description', 'Permanent Opt-Out Election form');
  form.append('metadata[stripe_session]', sessionId.slice(0, 480));
  const res = await fetch('https://api.lob.com/v1/letters', {
    method: 'POST',
    // The same session can never produce two letters, even if the request is retried.
    headers: { Authorization: lobAuth(), 'Idempotency-Key': sessionId.slice(0, 256) },
    body: form,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON body */ }
  return { ok: res.ok, status: res.status, data };
}

async function lobCancelLetter(id) {
  try {
    const res = await fetch(`https://api.lob.com/v1/letters/${encodeURIComponent(id)}`, {
      method: 'DELETE', headers: { Authorization: lobAuth() },
    });
    return res.ok;
  } catch (e) { return false; }
}

// Only our own hosts may be used for the return link from Stripe.
function siteOrigin(req) {
  const host = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').toLowerCase();
  if (host === 'howtostopjunkmail.org' || host === 'www.howtostopjunkmail.org') return 'https://howtostopjunkmail.org';
  if (/^howtostopjunkmail[a-z0-9-]*\.vercel\.app$/.test(host)) return `https://${host}`;
  if (/^localhost(:\d+)?$/.test(host)) return `http://${host}`;
  return 'https://howtostopjunkmail.org';
}

function readBody(req) {
  const b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  if (typeof b === 'string') { try { return JSON.parse(b); } catch (e) { return null; } }
  if (Buffer.isBuffer(b)) { try { return JSON.parse(b.toString('utf8')); } catch (e) { return null; } }
  return null;
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

module.exports = {
  PRICE_CENTS, PRODUCT, MAX_PDF_BYTES, TO_ADDRESS,
  keys, validateFrom, formEncode, stripe, lobCreateLetter, lobCancelLetter, siteOrigin, readBody, send,
};
