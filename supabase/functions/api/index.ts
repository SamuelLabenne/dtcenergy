// Server side of the site: everything that needs the secret key or sends email.
//   POST /api/quote-request    public
//   POST /api/login-link       public, always answers the same
//   POST /api/document-ready   admin only
import { createClient } from 'npm:@supabase/supabase-js@2';
import { documentMail, loginMail, requestMail, type Mail } from './email.ts';

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// Daily limits per kind. The Resend account is shared, so a flood of requests
// here must not use up its quota.
const dailyLimit = { quote_request: 20, login_link: 40, document_ready: 40 };
type Kind = keyof typeof dailyLimit;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 3_600_000;

function ok<T>({ data, error }: { data: T; error: unknown }): NonNullable<T> {
  if (error) throw error;
  return data as NonNullable<T>;
}

async function getSettings() {
  return ok(await db.from('settings').select('*').single()) as {
    site_url: string; mail_from: string; notify_email: string; admin_emails: string[];
  };
}

async function countMails(kind: Kind, since: string, recipient?: string) {
  let query = db.from('email_log').select('id', { count: 'exact', head: true }).eq('kind', kind).gte('created_at', since);
  if (recipient) query = query.eq('recipient', recipient);
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

async function send(kind: Kind, from: string, to: string, mail: Mail, documentId?: string): Promise<boolean> {
  if ((await countMails(kind, ago(24 * HOUR))) >= dailyLimit[kind]) {
    console.error(`daily limit reached for ${kind}`);
    return false;
  }
  const log = ok(
    await db.from('email_log').insert({ kind, recipient: to, document_id: documentId }).select('id').single(),
  ) as { id: number };
  let error: string | null = null;
  try {
    const key = Deno.env.get('RESEND_API_KEY');
    if (!key) throw new Error('RESEND_API_KEY is not set');
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': `dtc-${log.id}` },
      body: JSON.stringify({ from, to: [to], subject: mail.subject, html: mail.html, text: mail.text, reply_to: mail.replyTo }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Resend ${response.status}: ${(await response.text()).slice(0, 300)}`);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    console.error(kind, error);
  }
  await db.from('email_log').update({ status: error ? 'failed' : 'sent', error }).eq('id', log.id);
  return !error;
}

// ---------------------------------------------------------------- routes
const requestFields = [
  'customer_type', 'services', 'name', 'company_name', 'vat_number', 'email', 'phone',
  'property_street', 'property_postal_code', 'property_city', 'message',
];

async function quoteRequest(body: Record<string, unknown>) {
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

async function sendLoginLink(email: string) {
  const s = await getSettings();
  const isAdmin = s.admin_emails.includes(email);
  const { data: customer, error } = await db.from('customers').select('id').eq('email', email).maybeSingle();
  if (error) throw error;
  if (!isAdmin && !customer) return;
  if ((await countMails('login_link', ago(60_000), email)) >= 1) return;
  if ((await countMails('login_link', ago(HOUR), email)) >= 5) return;

  const [found] = ok(await db.rpc('login_identity', { p_email: email })) as { user_id: string; trusted: boolean }[];
  let userId = found?.user_id;
  if (found && !found.trusted) {
    // Somebody signed up with this address on their own, maybe with a password
    // we know nothing about. Never link that account: replace it.
    ok(await db.auth.admin.deleteUser(found.user_id));
    userId = undefined as unknown as string;
  }
  if (!userId) {
    userId = ok(await db.auth.admin.createUser({ email, email_confirm: true })).user!.id;
    ok(
      await db.from('profiles')
        .upsert({ id: userId, role: isAdmin ? 'admin' : 'customer', customer_id: customer?.id ?? null })
        .select(),
    );
  }
  const link = ok(await db.auth.admin.generateLink({ type: 'magiclink', email })).properties!;
  // In the fragment, so the token never reaches a server log.
  const url = `${s.site_url}/login/#token=${encodeURIComponent(link.hashed_token)}&type=${link.verification_type}`;
  await send('login_link', s.mail_from, email, loginMail(url));
}

function loginLink(body: Record<string, unknown>) {
  const email = String(body.email ?? '').trim().toLowerCase();
  if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply(400, { error: 'invalid email' });
  // Same answer at the same speed, whether or not we know the address.
  EdgeRuntime.waitUntil(sendLoginLink(email).catch((e) => console.error('login link', e)));
  return reply(200, { ok: true });
}

async function isAdminCall(request: Request) {
  const jwt = request.headers.get('Authorization')?.replace(/^Bearer /, '');
  if (!jwt) return false;
  const { data } = await db.auth.getUser(jwt);
  if (!data.user) return false;
  const { data: profile } = await db.from('profiles').select('role').eq('id', data.user.id).maybeSingle();
  return profile?.role === 'admin';
}

async function documentReady(request: Request, body: Record<string, unknown>) {
  if (!(await isAdminCall(request))) return reply(403, { error: 'admin only' });
  const { data: doc, error } = await db
    .from('documents')
    .select(`id, file_name, kind, order:orders!inner(
      property:properties(street, postal_code, city),
      orderer:customers!orders_ordered_by_fkey(name, email),
      payer:customers!orders_payer_id_fkey(name, email),
      viewers:order_viewers(customer:customers(name, email)))`)
    .eq('id', String(body.document_id))
    .maybeSingle();
  if (error) throw error;
  if (!doc || doc.kind !== 'certificate') return reply(404, { error: 'document not found' });

  // deno-lint-ignore no-explicit-any
  const order = doc.order as any;
  const people = new Map<string, string>();
  for (const c of [order.orderer, order.payer, ...order.viewers.map((v: any) => v.customer)]) people.set(c.email, c.name);
  const s = await getSettings();
  const p = order.property;
  let sent = 0;
  for (const [email, name] of people) {
    const mail = documentMail({
      name, fileName: doc.file_name, address: `${p.street}, ${p.postal_code} ${p.city}`, url: `${s.site_url}/portaal/`,
    });
    if (await send('document_ready', s.mail_from, email, mail, doc.id)) sent++;
  }
  return sent === people.size ? reply(200, { sent }) : reply(502, { error: 'email not sent', sent });
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (request.method !== 'POST') return reply(405, { error: 'method not allowed' });
  try {
    const raw = await request.text();
    if (raw.length > 20_000) return reply(413, { error: 'too large' });
    let body: Record<string, unknown>;
    try { body = JSON.parse(raw); } catch { return reply(400, { error: 'invalid json' }); }
    if (!body || typeof body !== 'object') return reply(400, { error: 'invalid json' });
    switch (new URL(request.url).pathname.split('/').pop()) {
      case 'quote-request': return await quoteRequest(body);
      case 'login-link': return loginLink(body);
      case 'document-ready': return await documentReady(request, body);
      default: return reply(404, { error: 'not found' });
    }
  } catch (e) {
    console.error(e);
    return reply(500, { error: 'server error' });
  }
});
