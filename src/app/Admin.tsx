import { useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { callApi } from './api';
import { Billing, exportPayments, type Payment } from './Billing';
import { address, customerType, date, dateTime, fromInput, mailKind, orderStatus, requestStatus, serviceName, toInput, type Address } from './labels';
import { get, supabase } from './supabase';
import { DownloadButton, Loading, Shell, Upload, useData, type Doc } from './ui';

type Service = keyof typeof serviceName;
type Request = {
  id: string; customer_type: keyof typeof customerType; services: Service[]; name: string;
  company_name: string | null; vat_number: string | null; email: string; phone: string | null;
  property_street: string; property_postal_code: string; property_city: string;
  message: string | null; status: keyof typeof requestStatus; created_at: string;
  orders?: { id: string; number: number }[];
};
export type Customer = {
  id: string; type: keyof typeof customerType; name: string; company_name: string | null;
  vat_number: string | null; email: string; phone: string | null;
};
export type Order = {
  billing: 'online' | 'invoice'; hold: boolean; amount_cents: number; billit_ref: string | null;
  billing_confirmed_at: string | null; paid_at: string | null; released_at: string | null;
  payer: Customer; payments: Payment[]; retain: boolean;
  id: string; number: number; status: keyof typeof orderStatus; visit_at: string | null; created_at: string;
  property: Address; customer: Customer; order_items: { service: Service }[]; documents: Doc[];
};

const services = (list: Service[]) => list.map((s) => serviceName[s]).join(', ');
export const title = (c: { name: string; company_name: string | null }) => (c.company_name ? `${c.company_name} (${c.name})` : c.name);
const Tag = ({ s, labels }: { s: string; labels: Record<string, string> }) => <span class={`tag ${s}`}>{labels[s]}</span>;

/** Runs an action, blocks double clicks and shows when it fails. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action: () => Promise<unknown>, message = 'Dat is niet gelukt. Probeer het opnieuw.') => {
    setBusy(true);
    setError('');
    try { await action(); return true; } catch (e) {
      console.error(e);
      setError((e as { code?: string })?.code === '23505' ? 'Er bestaat al een klant met dit e-mailadres.' : message);
      return false;
    } finally { setBusy(false); }
  };
  return { busy, run, setError, message: error && <p class="bad" role="alert">{error}</p> };
}

function Facts({ rows }: { rows: [string, ComponentChildren][] }) {
  return <dl class="facts">{rows.filter(([, v]) => v).map(([k, v]) => <><dt>{k}</dt><dd>{v}</dd></>)}</dl>;
}
const contact = (c: { email: string; phone: string | null }): [string, ComponentChildren][] => [
  ['E-mail', <a href={`mailto:${c.email}`}>{c.email}</a>],
  ['Telefoon', c.phone && <a href={`tel:${c.phone.replace(/[^+\d]/g, '')}`}>{c.phone}</a>],
];

// ------------------------------------------------------------- requests
function Requests() {
  const { data, error, reload } = useData(() =>
    get<Request[] | null>(supabase.from('quote_requests').select('*').order('created_at', { ascending: false }).limit(200)));
  return (
    <>
      <h1>Aanvragen</h1>
      {!data ? <Loading error={error} retry={reload} /> : !data.length ? <p class="muted">Nog geen aanvragen.</p> : (
        <ul class="list">
          {data.map((r) => (
            <li key={r.id}><a href={`#/aanvragen/${r.id}`}>
              <span class="grow">{title(r)}<small>{services(r.services)}, {r.property_city}</small></span>
              <span class="muted">{date(r.created_at)}</span>
              <Tag s={r.status} labels={requestStatus} />
            </a></li>
          ))}
        </ul>
      )}
    </>
  );
}

function RequestDetail({ id }: { id: string }) {
  const { data: r, error, reload } = useData(() =>
    get<Request | null>(supabase.from('quote_requests').select('*, orders(id, number)').eq('id', id).single()), [id]);
  const action = useAction();
  if (!r) return <Loading error={error} retry={reload} />;
  const order = r.orders?.[0];
  return (
    <>
      <a href="#/aanvragen">Alle aanvragen</a>
      <div class="head"><h1>{title(r)}</h1><Tag s={r.status} labels={requestStatus} /></div>
      <Facts rows={[
        ['Gevraagd', services(r.services)],
        ['Pand', address({ street: r.property_street, postal_code: r.property_postal_code, city: r.property_city })],
        ['Type', customerType[r.customer_type]],
        ['Btw-nummer', r.vat_number],
        ...contact(r),
        ['Opmerking', r.message],
        ['Ontvangen', dateTime(r.created_at)],
      ]} />
      <div class="actions">
        {order ? <a class="button" href={`#/dossiers/${order.id}`}>Naar dossier {order.number}</a> : (
          <button class="button" disabled={action.busy} onClick={() => action.run(async () => {
            location.hash = `#/dossiers/${await get<string | null>(supabase.rpc('create_order_from_request', { p_request_id: r.id }))}`;
          })}>Maak dossier</button>
        )}
        {!order && <StatusSelect value={r.status} labels={requestStatus} disabled={action.busy}
          onChange={(status) => action.run(async () => {
            await get(supabase.from('quote_requests').update({ status }).eq('id', r.id).select('id').single());
            await reload();
          })} />}
      </div>
      {!order && <p class="muted">Een dossier maakt ook de klant aan, zodat die kan inloggen op het portaal.</p>}
      {action.message}
    </>
  );
}

function StatusSelect({ value, labels, disabled, onChange }: {
  value: string; labels: Record<string, string>; disabled: boolean; onChange: (v: string) => void;
}) {
  return (
    <label class="field" style="margin:0"><span>Status</span>
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.currentTarget.value)}>
        {Object.entries(labels).map(([v, l]) => <option value={v}>{l}</option>)}
      </select>
    </label>
  );
}

// --------------------------------------------------------------- orders
const orderFields = `id, number, status, visit_at, created_at, billing, hold, retain, amount_cents, billit_ref,
  billing_confirmed_at, paid_at, released_at, payments(id, status, amount_cents, refunded_cents, mollie_payment_id, created_at),
  payer:customers!orders_payer_id_fkey(id, type, name, company_name, vat_number, email, phone),
  property:properties(street, postal_code, city),
  customer:customers!orders_ordered_by_fkey(id, type, name, company_name, vat_number, email, phone),
  order_items(service), documents(id, file_name, storage_path, kind, uploaded_at)`;

function OrderList({ orders }: { orders: Order[] }) {
  if (!orders.length) return <p class="muted">Nog geen dossiers.</p>;
  return (
    <ul class="list">
      {orders.map((o) => (
        <li key={o.id}><a href={`#/dossiers/${o.id}`}>
          <span class="muted">{o.number}</span>
          <span class="grow">{address(o.property)}<small>{title(o.customer)}, {services(o.order_items.map((i) => i.service))}</small></span>
          <Tag s={o.status} labels={orderStatus} />
        </a></li>
      ))}
    </ul>
  );
}

function Orders() {
  const { data, error, reload } = useData(() =>
    get(supabase.from('orders').select(orderFields).order('created_at', { ascending: false }).limit(200)) as Promise<unknown> as Promise<Order[]>);
  const action = useAction();
  return (
    <>
      <div class="head"><h1>Dossiers</h1>
        <div class="actions" style="margin:0">
          <button class="secondary" disabled={action.busy} onClick={() => action.run(exportPayments)}>Betalingen (csv)</button>
          <a class="secondary" href="#/dossiers/bewaartermijnen">Bewaartermijnen</a>
          <a class="secondary" href="#/dossiers/nieuw">Nieuw dossier</a>
        </div>
      </div>
      {action.message}
      {data ? <OrderList orders={data} /> : <Loading error={error} retry={reload} />}
    </>
  );
}

type Mail = { id: number; kind: keyof typeof mailKind; recipient: string; status: 'sending' | 'sent' | 'failed'; created_at: string };
const mailStatus = { sending: 'wordt verstuurd', sent: 'verstuurd', failed: 'niet verstuurd' };

function OrderDetail({ id }: { id: string }) {
  const { data, error, reload } = useData(async () => {
    const [order, mails, expiry] = await Promise.all([
      get(supabase.from('orders').select(orderFields).eq('id', id).single()) as Promise<unknown> as Promise<Order>,
      get<Mail[] | null>(supabase.from('email_log').select('id, kind, recipient, status, created_at').eq('order_id', id).order('id', { ascending: false }).limit(50)),
      supabase.rpc('order_delete_date', { p_order_id: id }).then(({ data, error }) => { if (error) throw error; return data as string | null; }),
    ]);
    return { order, mails, expiry };
  }, [id]);
  const action = useAction();
  if (!data) return <Loading error={error} retry={reload} />;
  const { order: o, mails, expiry } = data;
  const byKind = (kind: Doc['kind']) => o.documents.filter((d) => d.kind === kind).sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
  const update = (values: object) => action.run(async () => {
    await get(supabase.from('orders').update(values).eq('id', o.id).select('id').single());
    await reload();
  });

  async function notify(documentId: string, again = false) {
    await action.run(async () => {
      const { data } = await supabase.auth.getSession();
      await callApi('document-ready', { document_id: documentId, again }, data.session?.access_token);
    }, 'Het dossier is bijgewerkt, maar niet elke e-mail is verstuurd.');
    await reload();
  }
  const certificates = byKind('certificate');
  const open = !!(o.paid_at || o.released_at);

  return (
    <>
      <a href="#/dossiers">Alle dossiers</a>
      <div class="head"><h1>{address(o.property)}</h1><Tag s={o.status} labels={orderStatus} /></div>
      <Facts rows={[
        ['Dossier', o.number],
        ['Attesten', services(o.order_items.map((i) => i.service))],
        ['Klant', <a href={`#/klanten/${o.customer.id}`}>{title(o.customer)}</a>],
        ...contact(o.customer),
      ]} />
      <div class="fields">
        <StatusSelect value={o.status} labels={orderStatus} disabled={action.busy} onChange={(status) => update({ status })} />
        <label class="field">Plaatsbezoek
          <input type="datetime-local" value={o.visit_at ? toInput(o.visit_at) : ''} disabled={action.busy}
            onChange={(e) => update({ visit_at: e.currentTarget.value ? fromInput(e.currentTarget.value) : null })} />
        </label>
      </div>
      {action.message}

      <Billing order={o} reload={reload} onOpened={async () => { if (certificates[0]) await notify(certificates[0].id, true); }} />

      <h2>Attesten</h2>
      <p class="muted">{!o.billing_confirmed_at ? 'Kies eerst wie betaalt en bewaar dat. Daarna kan u attesten uploaden.'
        : open ? 'Attesten in dit dossier zijn vrijgegeven. De klant kan een nieuw attest meteen downloaden en krijgt een e-mail.'
        : o.billing === 'online' ? `Het attest blijft op slot tot ${title(o.payer)} online betaald heeft. De betaallink gaat automatisch per e-mail.`
        : o.hold ? 'Het attest blijft op slot tot u de factuur als betaald markeert.'
        : 'Na het uploaden kan de klant het attest meteen downloaden en krijgt die een e-mail.'}</p>
      {certificates.length > 0 && <ul class="list">
        {certificates.map((d) => (
          <li key={d.id}><div class="row">
            <span class="grow">{d.file_name}<small>{dateTime(d.uploaded_at)}, {open ? 'vrijgegeven' : 'op slot'}</small></span>
            <DownloadButton doc={d} />
            <DeleteButton doc={d} onDone={reload} />
          </div></li>
        ))}
      </ul>}
      {o.billing_confirmed_at && <Upload orderId={o.id} kind="certificate" label="Attest uploaden" onUploaded={(docId) => notify(docId!)} />}

      <h2>Bestanden van de klant</h2>
      {byKind('client_file').length ? (
        <ul class="list">
          {byKind('client_file').map((d) => (
            <li key={d.id}><div class="row">
              <span class="grow">{d.file_name}<small>{dateTime(d.uploaded_at)}</small></span>
              <DownloadButton doc={d} />
              <DeleteButton doc={d} onDone={reload} />
            </div></li>
          ))}
        </ul>
      ) : <p class="muted">De klant heeft nog niets opgeladen.</p>}

      {(mails.length > 0 || certificates.length > 0) && <>
        <div class="head"><h2>E-mails</h2>
          {certificates[0] && <button class="secondary" disabled={action.busy} onClick={() => notify(certificates[0].id, true)}>Mail opnieuw</button>}
        </div>
        <ul class="list">
          {mails.map((m) => (
            <li key={m.id}><div class="row">
              <span class="grow">{mailKind[m.kind]}<small>{m.recipient}</small></span>
              <span class={m.status === 'failed' ? 'bad' : 'muted'}>{mailStatus[m.status]}, {dateTime(m.created_at)}</span>
            </div></li>
          ))}
        </ul>
      </>}

      <h2>Bewaartermijn</h2>
      <p class="muted">{expiry ? `Dit dossier wordt met alle bestanden automatisch verwijderd op ${date(expiry)}. Nieuwe activiteit verlengt de termijn.`
        : 'Dit dossier wordt niet automatisch verwijderd.'}</p>
      <fieldset class="checks"><legend>Klacht of geschil</legend>
        <label><input type="checkbox" checked={o.retain} disabled={action.busy} onChange={(e) => update({ retain: e.currentTarget.checked })} /> Niet verwijderen zolang dit loopt</label>
      </fieldset>
    </>
  );
}

// ------------------------------------------------------------ retention
type Due = { kind: 'order' | 'request' | 'customer' | 'login'; id: string; label: string; expires: string };
type Run = { id: number; ran_at: string; deleted: Record<string, number>; files: number | null };
const dueLink = { order: '#/dossiers/', request: '#/aanvragen/', customer: '#/klanten/', login: '' };

function Retention() {
  const { data, error, reload } = useData(async () => {
    const [due, runs] = await Promise.all([
      get<Due[] | null>(supabase.rpc('retention_preview')),
      get<Run[] | null>(supabase.from('retention_runs').select('*').order('id', { ascending: false }).limit(1)),
    ]);
    return { due, run: runs[0] };
  });
  if (!data) return <Loading error={error} retry={reload} />;
  const { due, run } = data;
  return (
    <>
      <a href="#/dossiers">Alle dossiers</a>
      <h1>Bewaartermijnen</h1>
      <p>Elke nacht wordt verwijderd wat niet langer bewaard mag worden. Een dossier blijft tot het einde van het tiende jaar na de laatste activiteit. Verwijderen is definitief.</p>
      <p class="muted">{run ? `Laatste controle: ${dateTime(run.ran_at)}. Aantal verwijderde dossiers: ${run.deleted.orders}, aanvragen: ${run.deleted.requests}, klanten: ${run.deleted.customers}, bestanden: ${run.files ?? 0}.`
        : 'De eerste controle gebeurt vannacht.'}</p>
      <h2>Komende 90 dagen</h2>
      {!due.length ? <p class="muted">Er wordt niets verwijderd.</p> : (
        <ul class="list">
          {due.map((d) => {
            const row = <><span class="grow">{d.label}</span><span class="muted">{date(d.expires)}</span></>;
            return <li key={d.id}>{dueLink[d.kind] ? <a href={dueLink[d.kind] + d.id}>{row}</a> : <div class="row">{row}</div>}</li>;
          })}
        </ul>
      )}
    </>
  );
}

function DeleteButton({ doc, onDone }: { doc: Doc; onDone: () => Promise<void> }) {
  const action = useAction();
  return (
    <>
      <button class="link" disabled={action.busy} aria-label={`Verwijder ${doc.file_name}`} onClick={() => {
        if (!confirm(`${doc.file_name} definitief verwijderen?`)) return;
        action.run(async () => {
          await get(supabase.storage.from(doc.kind === 'certificate' ? 'certificates' : 'client-files').remove([doc.storage_path]));
          await get(supabase.from('documents').delete().eq('id', doc.id).select('id').single());
          await onDone();
        });
      }}>Verwijder</button>
      {action.message}
    </>
  );
}

function NewOrder({ customerId }: { customerId?: string }) {
  const { data: customers, error, reload } = useData(() =>
    get<Customer[] | null>(supabase.from('customers').select('*').order('name').limit(1000)));
  const action = useAction();
  if (!customers) return <Loading error={error} retry={reload} />;
  if (!customers.length) return <><h1>Nieuw dossier</h1><p>Voeg eerst een klant toe.</p><a class="button" href="#/klanten/nieuw">Nieuwe klant</a></>;
  return (
    <form onSubmit={(e) => {
      e.preventDefault();
      const f = new FormData(e.currentTarget);
      const chosen = f.getAll('services');
      if (!chosen.length) return action.setError('Kies minstens één attest.');
      const text = (n: string) => String(f.get(n)).trim();
      action.run(async () => {
        location.hash = `#/dossiers/${await get<string | null>(supabase.rpc('create_order', {
          p_customer_id: text('customer'), p_street: text('street'), p_postal_code: text('postal_code'), p_city: text('city'), p_services: chosen,
        }))}`;
      });
    }}>
      <a href="#/dossiers">Alle dossiers</a>
      <h1>Nieuw dossier</h1>
      <div class="fields">
        <label class="field wide">Klant
          <select name="customer" required>
            <option value="">Kies een klant</option>
            {customers.map((c) => <option value={c.id} selected={c.id === customerId}>{title(c)}, {c.email}</option>)}
          </select>
        </label>
        <label class="field wide">Straat en nummer<input name="street" required maxLength={160} /></label>
        <label class="field">Postcode<input name="postal_code" required pattern="[1-9][0-9]{3}" title="4 cijfers" inputMode="numeric" maxLength={4} /></label>
        <label class="field">Gemeente<input name="city" required maxLength={80} /></label>
      </div>
      <fieldset class="checks"><legend>Attesten</legend>
        {Object.entries(serviceName).map(([v, l]) => <label><input type="checkbox" name="services" value={v} /> {l}</label>)}
      </fieldset>
      {action.message}
      <button class="button" disabled={action.busy}>Dossier opslaan</button>
    </form>
  );
}

// ------------------------------------------------------------ customers
function Customers() {
  const { data, error, reload } = useData(() =>
    get<Customer[] | null>(supabase.from('customers').select('*').order('name').limit(1000)));
  return (
    <>
      <div class="head"><h1>Klanten</h1><a class="secondary" href="#/klanten/nieuw">Nieuwe klant</a></div>
      {!data ? <Loading error={error} retry={reload} /> : !data.length ? <p class="muted">Nog geen klanten.</p> : (
        <ul class="list">
          {data.map((c) => (
            <li key={c.id}><a href={`#/klanten/${c.id}`}>
              <span class="grow">{title(c)}<small>{c.email}</small></span><span class="tag">{customerType[c.type]}</span>
            </a></li>
          ))}
        </ul>
      )}
    </>
  );
}

function CustomerDetail({ id }: { id?: string }) {
  const { data, error, reload } = useData(async () => {
    if (!id) return { customer: undefined, orders: [] };
    const [customer, orders] = await Promise.all([
      get<Customer | null>(supabase.from('customers').select('*').eq('id', id).single()),
      get(supabase.from('orders').select(orderFields).eq('ordered_by', id).order('created_at', { ascending: false })) as Promise<unknown> as Promise<Order[]>,
    ]);
    return { customer, orders };
  }, [id]);
  const action = useAction();
  const [note, setNote] = useState('');
  if (!data) return <Loading error={error} retry={reload} />;
  const c = data.customer;
  return (
    <>
      <a href="#/klanten">Alle klanten</a>
      <h1>{c ? title(c) : 'Nieuwe klant'}</h1>
      <form key={c?.id} onSubmit={(e) => {
        e.preventDefault();
        setNote('');
        const f = new FormData(e.currentTarget);
        const text = (n: string) => String(f.get(n)).trim() || null;
        const row = {
          type: text('type'), name: text('name'), company_name: text('company_name'), vat_number: text('vat_number'),
          email: text('email')?.toLowerCase(), phone: text('phone'),
        };
        action.run(async () => {
          const table = supabase.from('customers');
          const saved = await get<{ id: string } | null>((c ? table.update(row).eq('id', c.id) : table.insert(row)).select('id').single());
          if (c) { await reload(); setNote('Opgeslagen.'); } else location.hash = `#/klanten/${saved.id}`;
        });
      }}>
        <div class="fields">
          <label class="field">Type<select name="type">
            {Object.entries(customerType).map(([v, l]) => <option value={v} selected={c?.type === v}>{l}</option>)}
          </select></label>
          <label class="field">Naam<input name="name" required maxLength={120} defaultValue={c?.name ?? ''} /></label>
          <label class="field">Bedrijf<input name="company_name" maxLength={160} defaultValue={c?.company_name ?? ''} /></label>
          <label class="field">Btw-nummer<input name="vat_number" maxLength={20} defaultValue={c?.vat_number ?? ''} /></label>
          <label class="field">E-mail (hiermee logt de klant in)<input name="email" type="email" required maxLength={254} defaultValue={c?.email ?? ''} /></label>
          <label class="field">Telefoon<input name="phone" type="tel" maxLength={40} defaultValue={c?.phone ?? ''} /></label>
        </div>
        <div class="actions">
          <button class="button" disabled={action.busy}>Klant opslaan</button>
          {c && <button type="button" class="secondary" disabled={action.busy} onClick={async () => {
            setNote('');
            if (await action.run(() => callApi('login-link', { email: c.email }))) setNote(`Loginlink aangevraagd voor ${c.email}.`);
          }}>Stuur loginlink</button>}
        </div>
      </form>
      {action.message}
      {note && <p class="good" role="status">{note}</p>}
      {c && <>
        <div class="head"><h2>Dossiers</h2><a class="secondary" href={`#/dossiers/nieuw/${c.id}`}>Nieuw dossier</a></div>
        <OrderList orders={data.orders} />
      </>}
    </>
  );
}

// -------------------------------------------------------------- routing
const sections = { aanvragen: 'Aanvragen', dossiers: 'Dossiers', klanten: 'Klanten' };
const route = () => location.hash.replace(/^#\//, '').split('/');

export default function Admin() {
  const [[section, id, extra], setRoute] = useState(route);
  useEffect(() => {
    const change = () => { setRoute(route()); scrollTo(0, 0); };
    addEventListener('hashchange', change);
    return () => removeEventListener('hashchange', change);
  }, []);
  const active = section in sections ? section : 'aanvragen';
  const nav = (
    <nav class="tabs-nav" aria-label="Beheer">
      {Object.entries(sections).map(([key, label]) => <a href={`#/${key}`} aria-current={key === active ? 'page' : undefined}>{label}</a>)}
    </nav>
  );
  let page;
  if (active === 'dossiers') page = id === 'nieuw' ? <NewOrder customerId={extra} /> : id === 'bewaartermijnen' ? <Retention /> : id ? <OrderDetail id={id} /> : <Orders />;
  else if (active === 'klanten') page = id === 'nieuw' ? <CustomerDetail /> : id ? <CustomerDetail id={id} /> : <Customers />;
  else page = id ? <RequestDetail id={id} /> : <Requests />;
  return <Shell role="admin" nav={nav}>{page}</Shell>;
}
