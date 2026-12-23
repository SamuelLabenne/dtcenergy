import { useState } from 'preact/hooks';
import { title, useAction, type Customer, type Order } from './Admin';
import { address, billingMethod, customerType, date, dateTime, euro, paymentStatus, toCents, type Address } from './labels';
import { get, supabase } from './supabase';
import { Loading, useData } from './ui';

export type Payment = {
  id: string; status: keyof typeof paymentStatus; amount_cents: number; refunded_cents: number;
  mollie_payment_id: string | null; created_at: string;
};

/** Who pays, how and how much. Fixed once the order is paid. */
export function Billing({ order: o, reload, onOpened }: {
  order: Order; reload: () => Promise<void>; onOpened: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(!o.billing_confirmed_at);
  const action = useAction();
  const payments = [...o.payments].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const received = payments.filter((p) => p.status === 'paid');
  const locked = !o.paid_at && !o.released_at;

  const open = (question: string, change: () => PromiseLike<{ data: unknown; error: unknown }>) => {
    if (!confirm(question)) return;
    action.run(async () => {
      const { error } = await change();
      if (error) throw error;
      await reload();
      await onOpened();
    });
  };

  return (
    <>
      <div class="head"><h2>Betaling</h2>
        {!o.paid_at && !editing && <button class="secondary" onClick={() => setEditing(true)}>Wijzigen</button>}
      </div>
      {editing && !o.paid_at ? (
        <BillingForm order={o} onCancel={o.billing_confirmed_at ? () => setEditing(false) : undefined}
          onSaved={async (opened) => { setEditing(false); await reload(); if (opened) await onOpened(); }} />
      ) : (
        <>
          <dl class="facts">
            <dt>Wie betaalt</dt><dd><a href={`#/klanten/${o.payer.id}`}>{title(o.payer)}</a></dd>
            <dt>Hoe</dt><dd>{billingMethod[o.billing]}{o.hold && ', attest op slot tot betaald'}</dd>
            {o.amount_cents > 0 && <><dt>Bedrag</dt><dd>{euro(o.amount_cents)} incl. btw</dd></>}
            <dt>Status</dt><dd>{o.paid_at ? `Betaald op ${dateTime(o.paid_at)}` : 'Nog niet betaald'}{!o.paid_at && o.released_at && ', attest vrijgegeven'}</dd>
          </dl>
          {o.billing === 'invoice' && (
            <label class="field" style="max-width:350px">Factuurnummer Billit
              <input maxLength={60} defaultValue={o.billit_ref ?? ''} disabled={action.busy} onChange={(e) => {
                const billit_ref = e.currentTarget.value.trim() || null;
                action.run(async () => {
                  await get(supabase.from('orders').update({ billit_ref }).eq('id', o.id).select('id').single());
                  await reload();
                });
              }} />
            </label>
          )}
          {!o.paid_at && (
            <div class="actions">
              <button class="secondary" disabled={action.busy} onClick={() =>
                open('Dit dossier als betaald markeren? Het attest wordt vrijgegeven en dit kan niet ongedaan gemaakt worden.',
                  () => supabase.rpc('mark_paid', { p_order_id: o.id }))}>Markeer als betaald</button>
              {locked && <button class="secondary" disabled={action.busy} onClick={() =>
                open('Attest vrijgeven zonder betaling?',
                  () => supabase.from('orders').update({ released_at: new Date().toISOString() }).eq('id', o.id).select('id').single())}>Vrijgeven zonder betaling</button>}
            </div>
          )}
        </>
      )}
      {action.message}
      {received.length > 1 && <p class="notice bad">Er is {received.length} keer betaald. Betaal het teveel terug in Mollie.</p>}
      {!o.paid_at && received.length > 0 && <p class="notice bad">Er is {euro(received[0].amount_cents)} ontvangen, maar dat is niet de prijs van dit dossier. Controleer dit in Mollie.</p>}
      {payments.length > 0 && (
        <ul class="list">
          {payments.map((p) => (
            <li key={p.id}><div class="row">
              <span class="grow">{euro(p.amount_cents)}<small>{!p.mollie_payment_id ? 'Handmatig' : p.mollie_payment_id.startsWith('tr_demo_') ? 'Testbetaling' : `Mollie ${p.mollie_payment_id}`}, {dateTime(p.created_at)}</small></span>
              {p.status === 'paid' && p.refunded_cents > 0 && <span class="muted">{euro(p.refunded_cents)} terugbetaald</span>}
              <span class="tag">{paymentStatus[p.status]}</span>
            </div></li>
          ))}
        </ul>
      )}
    </>
  );
}

function BillingForm({ order: o, onSaved, onCancel }: {
  order: Order; onSaved: (opened: boolean) => Promise<void>; onCancel?: () => void;
}) {
  const { data: customers, error, reload } = useData(() =>
    get<Customer[] | null>(supabase.from('customers').select('*').order('name').limit(1000)));
  const [payer, setPayer] = useState(o.payer.id);
  const [type, setType] = useState<Customer['type']>('private');
  const [method, setMethod] = useState(o.billing);
  const action = useAction();
  if (!customers) return <Loading error={error} retry={reload} />;
  const forType = (t: Customer['type']) => (t === 'private' ? 'online' : 'invoice');

  return (
    <form onSubmit={(e) => {
      e.preventDefault();
      const f = new FormData(e.currentTarget);
      const text = (n: string) => String(f.get(n) ?? '').trim();
      const amount = text('amount') ? toCents(text('amount')) : 0;
      if (amount === null) return action.setError('Vul een geldig bedrag in, bijvoorbeeld 250 of 250,50.');
      if (method === 'online' && amount < 100) return action.setError('Vul de prijs in die de klant online betaalt.');
      const hold = method === 'invoice' && f.get('hold') === 'on';
      action.run(async () => {
        let id = payer;
        if (payer === 'new') {
          const row = { type, name: text('name'), company_name: text('company_name') || null, email: text('email').toLowerCase() };
          id = (await get<{ id: string } | null>(supabase.from('customers').insert(row).select('id').single())).id;
          await reload(); // so a second try does not add the same customer again
          setPayer(id);
        }
        const { error } = await supabase.rpc('set_billing', {
          p_order_id: o.id, p_payer_id: id, p_billing: method, p_amount_cents: amount, p_hold: hold,
        });
        if (error) throw error;
        const wasLocked = !o.released_at && o.documents.some((d) => d.kind === 'certificate');
        await onSaved(wasLocked);
      });
    }}>
      <div class="fields">
        <label class="field wide">Wie betaalt?
          <select value={payer} onChange={(e) => {
            const id = e.currentTarget.value;
            setPayer(id);
            setMethod(forType(id === 'new' ? type : customers.find((c) => c.id === id)!.type));
          }}>
            {customers.map((c) => <option value={c.id}>{title(c)}, {customerType[c.type].toLowerCase()}{c.id === o.customer.id ? ' (aanvrager)' : ''}</option>)}
            <option value="new">Iemand anders toevoegen</option>
          </select>
        </label>
        {payer === 'new' && <>
          <label class="field">Type<select value={type} onChange={(e) => {
            const t = e.currentTarget.value as Customer['type'];
            setType(t);
            setMethod(forType(t));
          }}>{Object.entries(customerType).map(([v, l]) => <option value={v}>{l}</option>)}</select></label>
          <label class="field">Naam<input name="name" required maxLength={120} /></label>
          <label class="field">E-mail<input name="email" type="email" required maxLength={254} /></label>
          <label class="field">Bedrijf (optioneel)<input name="company_name" maxLength={160} /></label>
        </>}
        <label class="field">Hoe
          <select value={method} onChange={(e) => setMethod(e.currentTarget.value as Order['billing'])}>
            {Object.entries(billingMethod).map(([v, l]) => <option value={v}>{l}</option>)}
          </select>
        </label>
        <label class="field">Totaal incl. btw in euro{method === 'invoice' && ' (optioneel)'}
          <input name="amount" inputMode="decimal" required={method === 'online'} maxLength={8}
            defaultValue={o.amount_cents ? (o.amount_cents / 100).toFixed(2).replace('.', ',') : ''} />
        </label>
      </div>
      {method === 'invoice' && <fieldset class="checks"><label>
        <input type="checkbox" name="hold" defaultChecked={o.hold} /> Attest op slot houden tot de factuur betaald is
      </label></fieldset>}
      {action.message}
      <div class="actions" style="margin-top:0">
        <button class="button" disabled={action.busy}>Betaling opslaan</button>
        {onCancel && <button type="button" class="secondary" onClick={onCancel}>Annuleren</button>}
      </div>
    </form>
  );
}

/** List of received payments for the bookkeeping. Opens in Excel. */
export async function exportPayments() {
  type Row = Payment & { order: { number: number; paid_at: string | null; billit_ref: string | null; property: Address; payer: Customer } };
  const rows = await (get(
    supabase.from('payments')
      .select('*, order:orders!inner(number, paid_at, billit_ref, property:properties(street, postal_code, city), payer:customers!orders_payer_id_fkey(name, company_name, email, vat_number))')
      .in('status', ['paid', 'refunded']).order('created_at', { ascending: false }).limit(1000),
  ) as Promise<unknown> as Promise<Row[]>);
  const amount = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');
  // A leading = + - @ would run as a formula in Excel.
  const cell = (v: unknown) => `"${String(v ?? '').replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
  const lines = [
    ['Datum', 'Dossier', 'Klant', 'E-mail', 'Btw-nummer', 'Pand', 'Bedrag incl. btw', 'Terugbetaald', 'Mollie-nummer', 'Factuur Billit'],
    ...rows.map((p) => [
      date(p.order.paid_at ?? p.created_at), p.order.number, title(p.order.payer), p.order.payer.email, p.order.payer.vat_number,
      address(p.order.property), amount(p.amount_cents), amount(p.refunded_cents), p.mollie_payment_id ?? 'handmatig', p.order.billit_ref,
    ]),
  ].map((line) => line.map(cell).join(';'));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff', lines.join('\r\n')], { type: 'text/csv' }));
  a.download = 'betalingen.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
