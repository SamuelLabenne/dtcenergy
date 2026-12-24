// Server side of the site: everything that needs a secret key or sends email.
//   quote-request    public
//   login-link       public, always answers the same
//   payment-info     anyone with the payment link
//   start-payment    anyone with the payment link, or the logged-in payer
//   demo-payment     demo only: result picked on the fake checkout
//   mollie-webhook   called by Mollie
//   cleanup          called every night, deletes files nothing refers to any more
//   document-ready   admin only
import { ago, db, getSettings, HOUR, ok, preflight, reply, send } from './db.ts';
import { demoActive, finishDemo } from './demo.ts';
import { requestMail } from './email.ts';
import { sendLoginLink } from './login.ts';
import { NoKeyError, orderByToken, paymentInfo, startPayment, webhook } from './mollie.ts';
import { getOrder, mailAboutDocument } from './orders.ts';

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };
type Body = Record<string, unknown>;

const requestFields = [
  'customer_type', 'services', 'name', 'company_name', 'vat_number', 'email', 'phone',
  'property_street', 'property_postal_code', 'property_city', 'message',
];

async function quoteRequest(body: Body) {
  if (body.website) return reply(200, { ok: true }); // hidden field, only bots fill it in
  const { count } = await db.from('quote_requests').select('id', { count: 'exact', head: true }).gte('created_at', ago(HOUR));
  if ((count ?? 0) >= 30) return reply(429, { error: 'too many requests' });

  const row = Object.fromEntries(requestFields.map((f) => [f, body[f] ?? null]));
  const { data, error } = await db.from('quote_requests').insert(row).select().single();
  if (error) {
    // 22xxx and 23xxx: the input breaks a rule in the database
    if (/^2[23]/.test(error.code)) return reply(400, { error: 'invalid request' });
    throw error;
  }
  // Stored. A failing email must not make the visitor send it twice.
  EdgeRuntime.waitUntil(
    (async () => {
      const s = await getSettings();
      await send('quote_request', s.mail_from, s.notify_email, requestMail(data, `${s.site_url}/admin/#/aanvragen/${data.id}`));
    })().catch((e) => console.error('quote_request mail', e)),
  );
  return reply(200, { ok: true });
}

function loginLink(body: Body) {
  const email = String(body.email ?? '').trim().toLowerCase();
  if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply(400, { error: 'invalid email' });
  // Same answer at the same speed, whether or not we know the address.
  EdgeRuntime.waitUntil(sendLoginLink(email).catch((e) => console.error('login link', e)));
  return reply(200, { ok: true });
}

async function caller(request: Request): Promise<{ role: string; customer_id: string | null } | null> {
  const jwt = request.headers.get('Authorization')?.replace(/^Bearer /, '');
  if (!jwt) return null;
  const { data } = await db.auth.getUser(jwt);
  if (!data.user) return null;
  const { data: profile } = await db.from('profiles').select('role, customer_id').eq('id', data.user.id).maybeSingle();
  return profile;
}

async function documentReady(request: Request, body: Body) {
  if ((await caller(request))?.role !== 'admin') return reply(403, { error: 'admin only' });
  const sent = await mailAboutDocument(String(body.document_id), body.again === true);
  if (sent === null) return reply(404, { error: 'document not found' });
  return sent ? reply(200, { ok: true }) : reply(502, { error: 'email not sent' });
}

/** Open to anyone: it takes no input and only deletes what is due already. */
async function cleanup() {
  const files = ok(await db.rpc('expired_files')) as { bucket: string; path: string }[];
  let count = 0;
  for (const bucket of new Set(files.map((f) => f.bucket))) {
    const paths = files.filter((f) => f.bucket === bucket).map((f) => f.path);
    count += ok(await db.storage.from(bucket).remove(paths)).length;
  }
  if (count) {
    const { error } = await db.rpc('files_deleted', { p_count: count });
    if (error) throw error;
  }
  return reply(200, { ok: true });
}

async function start(request: Request, body: Body) {
  let order = await orderByToken(body.token);
  if (!order && typeof body.order_id === 'string') {
    const customer = (await caller(request))?.customer_id;
    const wanted = customer ? await getOrder(body.order_id) : null;
    if (wanted && wanted.payer_id === customer) order = wanted;
  }
  if (!order) return reply(404, { error: 'not found' });
  try {
    const url = await startPayment(order);
    return url ? reply(200, { url }) : reply(409, { error: 'nothing to pay' });
  } catch (e) {
    if (!(e instanceof NoKeyError)) throw e;
    console.error(e.message);
    return reply(503, { error: 'payments are not set up' });
  }
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return preflight();
  if (request.method !== 'POST') return reply(405, { error: 'method not allowed' });
  try {
    const route = new URL(request.url).pathname.split('/').pop();
    const raw = await request.text();
    if (raw.length > 20_000) return reply(413, { error: 'too large' });
    if (route === 'mollie-webhook') {
      const done = await webhook(new URLSearchParams(raw).get('id') ?? '');
      return done ? reply(200, { ok: true }) : reply(500, { error: 'try again' });
    }
    let body: Body;
    try { body = JSON.parse(raw); } catch { return reply(400, { error: 'invalid json' }); }
    if (!body || typeof body !== 'object') return reply(400, { error: 'invalid json' });
    switch (route) {
      case 'quote-request': return await quoteRequest(body);
      case 'login-link': return loginLink(body);
      case 'cleanup': return await cleanup();
      case 'document-ready': return await documentReady(request, body);
      case 'start-payment': return await start(request, body);
      case 'payment-info': {
        const order = await orderByToken(body.token);
        return order ? reply(200, await paymentInfo(order)) : reply(404, { error: 'not found' });
      }
      case 'demo-payment': {
        const order = (await demoActive()) ? await orderByToken(body.token) : null;
        if (!order) return reply(404, { error: 'not found' });
        return (await finishDemo(order, body.payment, body.status)) ? reply(200, { ok: true }) : reply(409, { error: 'payment not open' });
      }
      default: return reply(404, { error: 'not found' });
    }
  } catch (e) {
    console.error(e);
    return reply(500, { error: 'server error' });
  }
});
