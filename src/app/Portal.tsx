import { useState } from 'preact/hooks';
import { callApi } from './api';
import { address, date, dateTime, euro, orderStatus, serviceName, type Address } from './labels';
import { get, supabase } from './supabase';
import { DownloadButton, Loading, Shell, Upload, useData, type Doc } from './ui';

type Order = {
  id: string;
  number: number;
  status: keyof typeof orderStatus;
  visit_at: string | null;
  paid_at: string | null;
  billing: 'online' | 'invoice';
  amount_cents: number;
  payer_id: string;
  released_at: string | null;
  property: Address;
  order_items: { service: keyof typeof serviceName }[];
  documents: Doc[];
};

// Row level security limits this to the customer's own orders.
async function loadOrders() {
  const me = await get<{ id: string }[] | null>(supabase.from('customers').select('id'));
  const data = await get(
    supabase
      .from('orders')
      .select('id, number, status, visit_at, billing, amount_cents, payer_id, paid_at, released_at, property:properties(street,postal_code,city), order_items(service), documents(id,file_name,storage_path,kind,uploaded_at)')
      .order('created_at', { ascending: false }),
  );
  return { me: me[0]?.id, orders: data as unknown as Order[] };
}

export default function Portal() {
  return (
    <Shell role="customer">
      <Orders />
    </Shell>
  );
}

function Orders() {
  const { data, error, reload } = useData(loadOrders);
  return (
    <>
      <h1>Mijn dossiers</h1>
      {!data ? <Loading error={error} retry={reload} />
        : data.orders.length === 0 ? <p class="muted">U heeft nog geen dossiers.</p>
        : data.orders.map((order) => <Dossier key={order.id} order={order} isPayer={order.payer_id === data.me} reload={reload} />)}
    </>
  );
}

function Dossier({ order, isPayer, reload }: { order: Order; isPayer: boolean; reload: () => Promise<void> }) {
  const docs = [...order.documents].sort((a, b) => a.uploaded_at.localeCompare(b.uploaded_at));
  const certificates = docs.filter((d) => d.kind === 'certificate');
  const files = docs.filter((d) => d.kind === 'client_file');
  const unlocked = !!(order.paid_at || order.released_at);
  const open = order.status !== 'completed' && order.status !== 'cancelled';
  return (
    <section>
      <div class="head">
        <h2>{address(order.property)}</h2>
        <span class={`tag ${order.status}`}>{orderStatus[order.status]}</span>
      </div>
      <dl class="facts">
        <dt>Diensten</dt>
        <dd>{order.order_items.map((i) => serviceName[i.service]).join(', ')}</dd>
        <dt>Dossiernummer</dt>
        <dd>{order.number}</dd>
        {order.visit_at && (
          <>
            <dt>Gepland bezoek</dt>
            <dd>{dateTime(order.visit_at)}</dd>
          </>
        )}
      </dl>

      <h3>Attesten</h3>
      {certificates.length === 0
        ? <p class="muted">Uw attest verschijnt hier zodra het klaar is. U krijgt dan een e-mail.</p>
        : <Files docs={certificates} locked={!unlocked} />}
      {certificates.length > 0 && !unlocked && order.status !== 'cancelled' && (
        order.billing === 'online' && isPayer ? <PayButton order={order} />
          : <p class="muted">Het attest is klaar. U kunt het downloaden zodra de betaling ontvangen is.</p>
      )}

      <h3>Uw bestanden</h3>
      {files.length > 0 && <Files docs={files} />}
      {open ? (
        <>
          <p class="muted">Nuttig zijn plannen, facturen van isolatie, ramen of verwarming en foto's. Pdf of foto, max. 25 MB.</p>
          <Upload orderId={order.id} kind="client_file" label="Bestand toevoegen" onUploaded={reload} />
        </>
      ) : files.length === 0 && <p class="muted">Er zijn geen bestanden toegevoegd.</p>}
    </section>
  );
}

function PayButton({ order }: { order: Order }) {
  const [state, setState] = useState<'idle' | 'busy' | 'error'>('idle');
  return (
    <div class="actions">
      <button class="button" disabled={state === 'busy'} onClick={async () => {
        setState('busy');
        try {
          const { data } = await supabase.auth.getSession();
          const { url } = await callApi<{ url: string }>('start-payment', { order_id: order.id }, data.session?.access_token);
          location.assign(url);
        } catch (e) {
          console.error(e);
          setState('error');
        }
      }}>Betaal {euro(order.amount_cents)}</button>
      <span class="muted">Na betaling kunt u het attest downloaden.</span>
      {state === 'error' && <p class="bad" role="alert">Betalen lukt nu niet. Herlaad de pagina en probeer het opnieuw.</p>}
    </div>
  );
}

function Files({ docs, locked }: { docs: Doc[]; locked?: boolean }) {
  return (
    <ul class="list">
      {docs.map((doc) => (
        <li key={doc.id}>
          <div class="row">
            <span class="grow">{doc.file_name}<small>{date(doc.uploaded_at)}</small></span>
            {locked ? <span class="muted">Nog niet beschikbaar</span> : <DownloadButton doc={doc} />}
          </div>
        </li>
      ))}
    </ul>
  );
}
