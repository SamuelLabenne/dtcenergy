// Fake checkout, to show the payment flow without a Mollie account. Anybody with
// a payment link can "pay" here, so it only runs when settings.demo_payments is
// on and there is no Mollie key. Remove this file and its uses at go-live.
import { db, getSettings, ok } from './db.ts';
import { mailPaid, payUrl, type Order } from './orders.ts';

const PREFIX = 'tr_demo_';
export const isDemoId = (id: string) => id.startsWith(PREFIX);
export const demoActive = async () => !Deno.env.get('MOLLIE_API_KEY')?.trim() && (await getSettings()).demo_payments === true;

const checkout = async (o: Order, id: string) =>
  `${(await payUrl((await getSettings()).site_url, o.id)).replace('/betalen/', '/testbetaling/')}&p=${id}`;

export async function startDemo(o: Order, openId?: string) {
  if (openId) return checkout(o, openId);
  const id = PREFIX + crypto.randomUUID().replaceAll('-', '');
  const url = await checkout(o, id);
  ok(await db.from('payments').insert({ order_id: o.id, mollie_payment_id: id, amount_cents: o.amount_cents, checkout_url: url }).select('id'));
  return url;
}

/** The visitor picked a result. False when this payment is not open any more. */
export async function finishDemo(o: Order, id: unknown, status: unknown): Promise<boolean> {
  if (typeof id !== 'string' || !isDemoId(id) || !['paid', 'failed', 'cancelled', 'expired'].includes(status as string)) return false;
  const { data: p, error } = await db.from('payments').select('amount_cents, status')
    .eq('mollie_payment_id', id).eq('order_id', o.id).maybeSingle();
  if (error) throw error;
  if (p?.status !== 'open') return false;
  const [result] = ok(
    await db.rpc('apply_payment', { p_mollie_id: id, p_status: status, p_amount_cents: p.amount_cents, p_refunded_cents: 0 }),
  ) as { unlocked: boolean }[];
  if (result?.unlocked) await mailPaid(o.id);
  return true;
}
