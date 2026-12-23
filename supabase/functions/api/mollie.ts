import { ago, db, getSettings, ok } from './db.ts';
import { demoActive, isDemoId, startDemo } from './demo.ts';
import { address, getOrder, isOpen, isPayable, mailPaid, payUrl, type Order } from './orders.ts';

type Payment = {
  id: string; status: string; amount: { currency: string; value: string };
  amountRefunded?: { value: string }; metadata?: { order_id?: string };
  _links: { checkout?: { href: string } };
};

export class NoKeyError extends Error {}

async function mollie(path: string, init: { body?: unknown; idempotencyKey?: string } = {}): Promise<Payment> {
  const key = Deno.env.get('MOLLIE_API_KEY')?.trim();
  if (!key) throw new NoKeyError('MOLLIE_API_KEY is not set');
  // Demo: real money is refused here on purpose. Remove this line at go-live.
  if (!key.startsWith('test_')) throw new NoKeyError('only a Mollie test key is allowed');
  const response = await fetch(`https://api.mollie.com/v2${path}`, {
    method: init.body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
      ...(init.idempotencyKey && { 'Idempotency-Key': init.idempotencyKey }),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Mollie ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json();
}

const cents = (value = '0') => Math.round(Number(value) * 100);
const statusMap: Record<string, string> = { paid: 'paid', failed: 'failed', expired: 'expired', canceled: 'cancelled' };

/** Asks Mollie how a payment stands and records it. Unlocks when paid. */
async function sync(mollieId: string) {
  const p = await mollie(`/payments/${mollieId}`);
  if (p.amount.currency !== 'EUR') throw new Error(`unexpected currency on ${p.id}`);
  const [result] = ok(
    await db.rpc('apply_payment', {
      p_mollie_id: p.id, p_status: statusMap[p.status] ?? 'open',
      p_amount_cents: cents(p.amount.value), p_refunded_cents: cents(p.amountRefunded?.value),
    }),
  ) as { order_id: string; unlocked: boolean }[];
  return { payment: p, orderId: result?.order_id, unlocked: !!result?.unlocked };
}

/** Mollie sends only an id, unsigned. We believe nothing until we asked back. */
export async function webhook(id: string): Promise<boolean> {
  if (!/^tr_\w{1,40}$/.test(id) || isDemoId(id)) return true;
  const { data, error } = await db.from('payments').select('id').eq('mollie_payment_id', id).maybeSingle();
  if (error) throw error;
  if (!data) return true; // not ours
  const { orderId, unlocked } = await sync(id);
  // False makes Mollie call again later, so a failed email gets another try.
  return unlocked ? await mailPaid(orderId) : true;
}

export async function orderByToken(token: unknown): Promise<Order | null> {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
  const { data, error } = await db.from('payment_links').select('order_id').eq('token', token).maybeSingle();
  if (error) throw error;
  return data ? getOrder(data.order_id) : null;
}

const latestPayment = async (orderId: string) => {
  const { data, error } = await db.from('payments')
    .select('mollie_payment_id, status, amount_cents, checkout_url, created_at')
    .eq('order_id', orderId).not('mollie_payment_id', 'is', null)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data;
};

/** What the payment page shows. Checks Mollie itself, in case a call got lost. */
export async function paymentInfo(o: Order) {
  let last = await latestPayment(o.id);
  if (last?.status === 'open' && !o.paid_at && !isDemoId(last.mollie_payment_id)) {
    try {
      const { unlocked } = await sync(last.mollie_payment_id);
      if (unlocked) EdgeRuntime.waitUntil(mailPaid(o.id).catch((e) => console.error('paid mail', e)));
      o = (await getOrder(o.id))!;
      last = await latestPayment(o.id);
    } catch (e) {
      console.error('sync', e);
    }
  }
  return {
    number: o.number, address: address(o), services: o.order_items.map((i) => i.service), amount_cents: o.amount_cents,
    state: o.paid_at ? 'paid' : isPayable(o) ? 'open' : 'closed',
    last: last?.status ?? null,
    has_document: isOpen(o) && o.documents.some((d) => d.kind === 'certificate'),
  };
}
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

/** Address of Mollie's checkout. Two tabs or two clicks give one payment. */
export async function startPayment(o: Order): Promise<string | null> {
  if (!isPayable(o)) return null;
  const last = await latestPayment(o.id);
  const reusable = last?.status === 'open' && last.amount_cents === o.amount_cents && last.created_at > ago(45 * 60_000);
  if (await demoActive()) return startDemo(o, reusable && isDemoId(last.mollie_payment_id) ? last.mollie_payment_id : undefined);
  if (reusable && !isDemoId(last.mollie_payment_id)) {
    const { payment, unlocked } = await sync(last.mollie_payment_id);
    if (unlocked) { await mailPaid(o.id); return null; }
    if (payment.status === 'open' && payment._links.checkout) return payment._links.checkout.href;
  }
  const s = await getSettings();
  const { count, error } = await db.from('payments').select('id', { count: 'exact', head: true }).eq('order_id', o.id);
  if (error) throw error;
  if ((count ?? 0) >= 50) throw new Error(`too many payments for order ${o.number}`);
  const p = await mollie('/payments', {
    idempotencyKey: `${o.id}-${o.amount_cents}-${count}`,
    body: {
      amount: { currency: 'EUR', value: (o.amount_cents / 100).toFixed(2) },
      description: `DTC Energy dossier ${o.number}`,
      redirectUrl: `${await payUrl(s.site_url, o.id)}&terug=1`,
      webhookUrl: `${Deno.env.get('SUPABASE_URL')}/functions/v1/api/mollie-webhook`,
      locale: 'nl_BE',
      metadata: { order_id: o.id },
    },
  });
  const url = p._links.checkout!.href;
  const { error: failed } = await db.from('payments').upsert(
    { order_id: o.id, mollie_payment_id: p.id, amount_cents: o.amount_cents, checkout_url: url },
    { onConflict: 'mollie_payment_id', ignoreDuplicates: true },
  );
  if (failed) throw failed;
  return url;
}
