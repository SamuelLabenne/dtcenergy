import { ago, db, getSettings, ok, send } from './db.ts';
import { documentMail, paidMail, payMail, waitingMail } from './email.ts';
import { loginUrl } from './login.ts';

type Person = { name: string; email: string };
export type Order = {
  id: string; number: number; status: string; billing: 'online' | 'invoice'; amount_cents: number;
  payer_id: string; paid_at: string | null; released_at: string | null;
  property: { street: string; postal_code: string; city: string };
  order_items: { service: string }[];
  documents: { id: string; file_name: string; kind: string; uploaded_at: string }[];
  orderer: Person; payer: Person; viewers: { customer: Person }[];
};

export async function getOrder(id: string): Promise<Order | null> {
  const { data, error } = await db.from('orders').select(`id, number, status, billing, amount_cents, payer_id, paid_at, released_at,
      property:properties(street, postal_code, city), order_items(service), documents(id, file_name, kind, uploaded_at),
      orderer:customers!orders_ordered_by_fkey(name, email), payer:customers!orders_payer_id_fkey(name, email),
      viewers:order_viewers(customer:customers(name, email))`).eq('id', id).maybeSingle();
  if (error) throw error;
  return data as unknown as Order | null;
}

export const address = (o: Order) => `${o.property.street}, ${o.property.postal_code} ${o.property.city}`;
export const isOpen = (o: Order) => !!(o.paid_at || o.released_at);
export const isPayable = (o: Order) => o.billing === 'online' && !o.paid_at && o.amount_cents > 0 && o.status !== 'cancelled';

function people(o: Order) {
  const all = new Map<string, string>();
  for (const p of [o.orderer, o.payer, ...o.viewers.map((v) => v.customer)]) all.set(p.email, p.name);
  return [...all].map(([email, name]) => ({ email, name }));
}

/** Address of the payment page. The token is made when first needed. */
export async function payUrl(site: string, orderId: string) {
  await db.from('payment_links').upsert({ order_id: orderId }, { onConflict: 'order_id', ignoreDuplicates: true });
  const { token } = ok(await db.from('payment_links').select('token').eq('order_id', orderId).single()) as { token: string };
  return `${site}/betalen/?t=${token}`;
}

/** Tells everybody on the order about a certificate, depending on the lock. */
export async function mailAboutDocument(documentId: string, again: boolean) {
  const { data: doc, error } = await db.from('documents').select('id, order_id, file_name, kind').eq('id', documentId).maybeSingle();
  if (error) throw error;
  if (!doc || doc.kind !== 'certificate') return null;
  const o = (await getOrder(doc.order_id))!;
  const s = await getSettings();
  const about = { order_id: o.id, document_id: doc.id };
  const failed: string[] = [];

  for (const p of people(o)) {
    let kind: 'document_ready' | 'payment_request' | 'payment_waiting';
    let mail;
    if (isOpen(o)) {
      kind = 'document_ready';
      mail = documentMail({ name: p.name, fileName: doc.file_name, address: address(o), url: `${s.site_url}/portaal/` });
    } else if (isPayable(o) && p.email === o.payer.email) {
      kind = 'payment_request';
      mail = payMail({ name: p.name, address: address(o), services: o.order_items.map((i) => i.service), cents: o.amount_cents, url: await payUrl(s.site_url, o.id) });
    } else {
      kind = 'payment_waiting';
      mail = waitingMail({ name: p.name, address: address(o), online: o.billing === 'online' });
    }
    if (kind !== 'document_ready' && !again) {
      // Several certificates in a row: one payment email is enough.
      const { count } = await db.from('email_log').select('id', { count: 'exact', head: true })
        .match({ kind, order_id: o.id, recipient: p.email }).neq('status', 'failed').gte('created_at', ago(15 * 60_000));
      if (count) continue;
    }
    if (!(await send(kind, s.mail_from, p.email, mail, about))) failed.push(p.email);
  }
  return failed.length === 0;
}

/** After an online payment. The database refuses a second one per person. */
export async function mailPaid(orderId: string) {
  const { data, error } = await db.from('email_log').select('recipient').eq('order_id', orderId).eq('kind', 'payment_received').neq('status', 'failed');
  if (error) throw error;
  const done = new Set(data.map((d) => d.recipient));
  const o = (await getOrder(orderId))!;
  const s = await getSettings();
  let complete = true;
  for (const p of people(o)) {
    if (done.has(p.email)) continue;
    const mail = async () => paidMail({
      name: p.name, address: address(o), cents: o.amount_cents, isPayer: p.email === o.payer.email,
      hasDocument: o.documents.some((d) => d.kind === 'certificate'),
      url: (await loginUrl(s, p.email)) ?? `${s.site_url}/login/`,
    });
    if (!(await send('payment_received', s.mail_from, p.email, mail, { order_id: o.id }))) complete = false;
  }
  return complete;
}
