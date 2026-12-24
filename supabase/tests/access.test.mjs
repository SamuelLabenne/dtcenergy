// Runs the migrations in an in-memory Postgres and checks who can see what.
// The auth and storage schemas are minimal stand-ins for the Supabase ones.
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const db = new PGlite();
await db.exec(`
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth; create schema storage;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text, created_at timestamptz default now());
  alter table storage.objects enable row level security;
  grant usage on schema public, auth, storage to anon, authenticated, service_role;
  grant all on storage.objects to anon, authenticated;
`);
const dir = new URL('../migrations/', import.meta.url);
for (const f of readdirSync(dir).sort()) await db.exec(readFileSync(new URL(f, dir), 'utf8'));

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const [admin, a, b, stranger] = [1, 2, 3, 4].map(id);
const [custA, custB, prop, order] = [11, 12, 21, 31].map(id);
await db.exec(`
  insert into auth.users values ('${admin}', 'admin@example.com'), ('${a}', 'a@example.com'), ('${b}', 'b@example.com'), ('${stranger}', 'x@example.com');
  insert into customers (id, type, name, email) values
    ('${custA}', 'professional', 'A', 'a@example.com'), ('${custB}', 'private', 'B', 'b@example.com');
  update profiles set role = 'admin' where id = '${admin}';
  update profiles set customer_id = '${custA}' where id = '${a}';
  update profiles set customer_id = '${custB}' where id = '${b}';
  insert into properties (id, street, postal_code, city) values ('${prop}', 'Teststraat 1', '2000', 'Antwerpen');
  insert into orders (id, property_id, ordered_by, payer_id, status) values ('${order}', '${prop}', '${custA}', '${custA}', 'ready');
  insert into documents (order_id, storage_path, file_name) values ('${order}', 'x/epc.pdf', 'epc.pdf');
  insert into storage.objects (bucket_id, name) values ('certificates', 'x/epc.pdf');
`);

async function as(role, uid, sql) {
  await db.exec(`set test.uid = '${uid ?? ''}'; set role ${role}`);
  try { const r = await db.query(sql); return r.rows.length || r.affectedRows || 0; }
  finally { await db.exec('reset role'); }
}
let n = 0;
const sees = async (label, want, role, uid, sql) => { assert.equal(await as(role, uid, sql), want, label); n++; };
const denied = async (label, role, uid, sql) => { await assert.rejects(as(role, uid, sql), label); n++; };

const file = `select * from storage.objects`;
const request = (extra = '', val = '', type = 'private') =>
  `insert into quote_requests (customer_type, services, name, email, property_street, property_postal_code, property_city${extra})
   values ('${type}', '{epc}', 'Test Persoon', 't@example.com', 'Straat 1', '2000', 'Antwerpen'${val})`;

// Visitors
await denied('visitor cannot write requests directly', 'anon', null, request());
await sees('the server can store a request', 1, 'service_role', null, request());
await sees('all four services fit', 1, 'service_role', null, request().replace('{epc}', '{epc,asbestos,electrical,other}').replace('t@example.com', 'all@example.com'));
await db.exec(`delete from quote_requests where email = 'all@example.com'`);
await denied('professional needs a company', 'service_role', null, request('', '', 'professional'));
await denied('visitor cannot look up logins', 'anon', null, `select * from login_identity('a@example.com')`);
await denied('visitor cannot read requests', 'anon', null, 'select * from quote_requests');
for (const t of ['customers', 'profiles', 'orders', 'documents', 'payments', 'audit_log', 'settings', 'email_log'])
  await denied(`visitor cannot read ${t}`, 'anon', null, `select * from ${t}`);
await sees('visitor sees no files', 0, 'anon', null, file);

// Customers
for (const t of ['orders', 'documents', 'properties', 'customers', 'profiles'])
  await sees(`A sees own ${t}`, 1, 'authenticated', a, `select * from ${t}`);
for (const u of [b, stranger]) for (const t of ['orders', 'documents', 'properties', 'quote_requests'])
  await sees(`others see no ${t}`, 0, 'authenticated', u, `select * from ${t}`);
await sees('locked file stays closed', 0, 'authenticated', a, file);
await sees('A cannot mark an order paid', 0, 'authenticated', a, 'update orders set paid_at = now()');
await sees('A cannot become admin', 0, 'authenticated', a, `update profiles set role = 'admin'`);
await denied('A cannot add a viewer', 'authenticated', b, `insert into order_viewers values ('${order}', '${custB}')`);

// Unlocking
await sees('admin can release', 1, 'authenticated', admin, 'update orders set released_at = now()');
await sees('A opens a released file', 1, 'authenticated', a, file);
await sees('B still cannot', 0, 'authenticated', b, file);
await sees('admin adds B as viewer', 1, 'authenticated', admin, `insert into order_viewers values ('${order}', '${custB}')`);
await sees('B can now open it', 1, 'authenticated', b, file);
await db.exec('update orders set released_at = null');
await sees('locked again', 0, 'authenticated', a, file);
await db.exec('update orders set paid_at = now()');
await sees('A opens a paid file', 1, 'authenticated', a, file);
await sees('admin reads requests', 1, 'authenticated', admin, 'select * from quote_requests');


// Customer uploads
const cf = (path, o = order, kind = 'client_file') =>
  `insert into documents (order_id, storage_path, file_name, kind) values ('${o}', '${path}', 'plan.pdf', '${kind}')`;
const obj = (name, bucket = 'client-files') => `insert into storage.objects (bucket_id, name) values ('${bucket}', '${name}')`;
const mine = `select * from storage.objects where bucket_id = 'client-files'`;
await db.exec('delete from order_viewers');
await sees('A uploads a file', 1, 'authenticated', a, obj(`${order}/plan.pdf`));
await sees('A registers the file', 1, 'authenticated', a, cf(`${order}/plan.pdf`));
await sees('A opens the own file', 1, 'authenticated', a, mine);
await sees('B does not see it', 0, 'authenticated', b, mine);
await denied('B cannot upload to the order of A', 'authenticated', b, obj(`${order}/b.pdf`));
await denied('B cannot register a file there', 'authenticated', b, cf(`${order}/b.pdf`));
await denied('A cannot pass a file off as certificate', 'authenticated', a, cf(`${order}/c.pdf`, order, 'certificate'));
await denied('A cannot write to certificates', 'authenticated', a, obj(`${order}/c.pdf`, 'certificates'));
await denied('A cannot use an odd path', 'authenticated', a, obj('../x.pdf'));
await db.exec(`update orders set status = 'completed'`);
await denied('closed order takes no files', 'authenticated', a, obj(`${order}/late.pdf`));
await db.exec(`update orders set status = 'planned', paid_at = null, released_at = null`);

// Admin actions
const billing = (payer, method, cents, hold = false) =>
  `select set_billing('${order}', '${payer}', '${method}', ${cents}, ${hold})`;
await denied('no certificate before the payer is confirmed', 'authenticated', admin,
  `select add_certificate('${order}', '${order}/early.pdf', 'early.pdf')`);
await denied('A cannot set billing', 'authenticated', a, billing(custA, 'invoice', 0));
await sees('admin confirms an invoice', 1, 'authenticated', admin, billing(custA, 'invoice', 0));
const cert = `select add_certificate('${order}', '${order}/new.pdf', 'new.pdf')`;
await denied('A cannot add a certificate', 'authenticated', a, cert);
await denied('A cannot create an order', 'authenticated', a, `select create_order('${custA}', 'S 1', '2000', 'AA', '{epc}')`);
await sees('order is locked again', 0, 'authenticated', a, `select * from storage.objects where bucket_id = 'certificates'`);
await sees('admin adds a certificate', 1, 'authenticated', admin, cert);
await sees('which unlocks the order', 1, 'authenticated', a, `select * from orders where status = 'ready' and released_at is not null`);
await sees('A opens the certificate', 1, 'authenticated', a, `select * from storage.objects where bucket_id = 'certificates'`);
const convert = `select create_order_from_request(id) from quote_requests`;
await denied('A cannot convert requests', 'authenticated', a, `select create_order_from_request('${order}')`);
await sees('admin converts a request', 1, 'authenticated', admin, convert);
await sees('twice gives no second order', 1, 'authenticated', admin, convert);
await sees('one order was made', 1, 'authenticated', admin, `select * from orders where quote_request_id is not null`);
await sees('with its customer', 1, 'authenticated', admin, `select * from customers where email = 't@example.com'`);
await sees('customers cannot read settings', 0, 'authenticated', a, 'select * from settings');
await sees('or the audit log', 0, 'authenticated', a, 'select * from audit_log');

// Online payment: A ordered, B pays
const certs = `select * from storage.objects where bucket_id = 'certificates'`;
const pay = (mollie, status, cents, back = 0) => `select * from apply_payment('${mollie}', '${status}', ${cents}, ${back}) where unlocked`;
const newPayment = (mollie, cents) => db.exec(`insert into payments (order_id, mollie_payment_id, amount_cents) values ('${order}', '${mollie}', ${cents})`);
await denied('online needs a price', 'authenticated', admin, billing(custB, 'online', 0));
await sees('admin switches to online', 1, 'authenticated', admin, billing(custB, 'online', 25000));
await sees('that locks it for the orderer', 0, 'authenticated', a, certs);
await sees('and for the payer', 0, 'authenticated', b, certs);
await sees('both see the order', 1, 'authenticated', b, `select * from orders where id = '${order}'`);
await db.exec(`insert into payment_links (order_id) values ('${order}')`);
await denied('customers cannot read payment links', 'authenticated', a, 'select token from payment_links');
await denied('nor can the admin read the secret', 'authenticated', admin, 'select token from payment_links');
await sees('a second upload stays locked', 1, 'authenticated', admin, `select add_certificate('${order}', '${order}/two.pdf', 'two.pdf')`);
await sees('really', 0, 'authenticated', b, certs);
await sees('same billing again keeps the link', 1, 'authenticated', admin, billing(custB, 'online', 25000));
await sees('link is there', 1, 'service_role', null, 'select * from payment_links');
await sees('new price', 1, 'authenticated', admin, billing(custB, 'online', 30000));
await sees('drops the link', 0, 'service_role', null, 'select * from payment_links');
await denied('A cannot report a payment', 'authenticated', a, pay('tr_1', 'paid', 30000));
await denied('A cannot mark as paid', 'authenticated', a, `select mark_paid('${order}')`);
await sees('unknown payment does nothing', 0, 'service_role', null, pay('tr_x', 'paid', 30000));
await newPayment('tr_old', 25000);
await sees('payment of an old price does not unlock', 0, 'service_role', null, pay('tr_old', 'paid', 25000));
await newPayment('tr_1', 30000);
for (const st of ['open', 'failed', 'expired', 'cancelled'])
  await sees(`${st} does not unlock`, 0, 'service_role', null, pay('tr_1', st, 30000));
await sees('a wrong amount does not unlock', 0, 'service_role', null, pay('tr_1', 'paid', 100));
await sees('still locked', 0, 'authenticated', b, certs);
await sees('the full amount unlocks', 1, 'service_role', null, pay('tr_1', 'paid', 30000));
await sees('reported twice is fine', 1, 'service_role', null, pay('tr_1', 'paid', 30000));
await sees('a late message changes nothing', 1, 'service_role', null, pay('tr_1', 'expired', 30000));
await sees('payer opens it', 1, 'authenticated', b, certs);
await sees('orderer opens it', 1, 'authenticated', a, certs);
await denied('price is frozen after payment', 'authenticated', admin, billing(custB, 'online', 100));
await sees('refund is recorded', 0, 'service_role', null, pay('tr_1', 'paid', 30000, 30000));
await sees('as refunded', 1, 'authenticated', admin, `select * from payments where status = 'refunded'`);
const confirmMail = `insert into email_log (kind, recipient, order_id) values ('payment_received', 'b@example.com', '${order}')`;
await sees('one confirmation email', 1, 'service_role', null, confirmMail);
await denied('never two', 'service_role', null, confirmMail);

// Invoice with a hold, then paid by hand
await db.exec(`update orders set paid_at = null, released_at = null where id = '${order}'`);
await sees('invoice with hold', 1, 'authenticated', admin, billing(custA, 'invoice', 0, true));
await sees('stays locked', 0, 'authenticated', a, certs);
await sees('admin marks it paid', 1, 'authenticated', admin, `select mark_paid('${order}')`);
await sees('and it opens', 1, 'authenticated', a, certs);
await db.exec(`update orders set paid_at = null where id = '${order}'`);
await sees('plain invoice', 1, 'authenticated', admin, billing(custA, 'invoice', 0));
await sees('opens straight away', 1, 'authenticated', a, certs);
await sees('converted request of a private customer is online', 1, 'authenticated', admin, `select * from orders where quote_request_id is not null and billing = 'online'`);

// Logins
const trusted = (mail) => `select * from login_identity('${mail}') where trusted`;
await denied('A cannot look up logins', 'authenticated', a, trusted('a@example.com'));
await sees('linked login is trusted', 1, 'service_role', null, trusted('A@example.com'));
await sees('own sign-up is not trusted', 0, 'service_role', null, trusted('x@example.com'));
await db.exec(`update customers set email = 'new@example.com' where id = '${custA}'`);
await sees('old mailbox loses access', 0, 'authenticated', a, 'select * from orders');

// Retention
await denied('customer cannot see what will be deleted', 'authenticated', b, 'select * from retention_preview()');
await denied('customer cannot ask for a delete date', 'authenticated', b, `select order_delete_date('${id(1)}')`);
await denied('customer cannot start the deletion', 'authenticated', b, 'select private.delete_expired()');
await denied('admin cannot start it by hand either', 'authenticated', admin, 'select private.delete_expired()');
await denied('visitor cannot list files', 'anon', null, 'select * from expired_files()');
await denied('customer cannot list files', 'authenticated', b, 'select * from expired_files()');
await sees('customer sees no runs', 0, 'authenticated', b, 'select * from retention_runs');

const is = (label, got, want) => { assert.deepEqual(got, want, label); n++; };
const one = async (sql) => Object.values((await db.query(sql)).rows[0])[0];
const count = (table, where = 'true') => one(`select count(*)::int from ${table} where ${where}`);
const day = async (sql) => one(`select to_char((${sql}), 'YYYY-MM-DD')`);
// A clean database with orders made on chosen days.
await db.exec(`truncate customers, properties, quote_requests, orders, documents, payments, audit_log, email_log, retention_runs cascade;
  delete from auth.users where id <> '${admin}'; delete from storage.objects;
  insert into profiles (id, role) values ('${admin}', 'admin') on conflict (id) do update set role = 'admin';`);
let k = 100;
async function dossier(created, { status = 'completed', paid = null, cert = null, pay = null, email = `k${k}@example.com`, extra = '' } = {}) {
  const [c, p, o, r, u] = [k++, k++, k++, k++, k++].map(id);
  await db.exec(`insert into auth.users (id, email) values ('${u}', '${email}');
    insert into customers (id, type, name, email, created_at) values ('${c}', 'private', 'Klant', '${email}', '${created}');
    update profiles set customer_id = '${c}', created_at = '${created}' where id = '${u}';
    insert into properties (id, street, postal_code, city) values ('${p}', 'S 1', '2000', 'AA');
    insert into quote_requests (id, customer_type, services, name, email, property_street, property_postal_code, property_city, customer_id, created_at, status)
      values ('${r}', 'private', '{epc}', 'Klant', '${email}', 'S 1', '2000', 'AA', '${c}', '${created}', 'accepted');
    insert into orders (id, property_id, ordered_by, payer_id, quote_request_id, status, created_at, amount_cents)
      values ('${o}', '${p}', '${c}', '${c}', '${r}', '${status}', '${created}', 100);
    insert into email_log (kind, recipient, order_id, status, created_at) values ('payment_received', '${email}', '${o}', 'sent', '${created}');`);
  if (cert) await db.exec(`insert into documents (order_id, storage_path, file_name, uploaded_at, uploaded_by) values ('${o}', '${o}/a.pdf', 'a.pdf', '${cert}', null);
    insert into storage.objects (bucket_id, name, created_at) values ('certificates', '${o}/a.pdf', '${cert}')`);
  if (pay) await db.exec(`insert into payments (order_id, status, amount_cents, created_at, updated_at) values ('${o}', 'paid', 100, '${pay}', '${pay}')`);
  if (paid) await db.exec(`update orders set paid_at = '${paid}' where id = '${o}'`);
  if (extra) await db.exec(`update orders set ${extra} where id = '${o}'`);
  return { o, c, u };
}
const expiry = (o) => day(`select private.order_expiry(o) from orders o where id = '${o}'`);
const run = () => one('select private.delete_expired()');

const y = await one(`select extract(year from now() at time zone 'Europe/Brussels')::int`);
const lastDay = await dossier(`${y - 11}-03-01`, { cert: `${y - 11}-12-31 12:00+01`, paid: `${y - 11}-04-01`, pay: `${y - 11}-04-01` });
const nextDay = await dossier(`${y - 11}-03-01`, { cert: `${y - 10}-01-01 12:00+01`, paid: `${y - 11}-04-01`, pay: `${y - 11}-04-01` });
const disputed = await dossier(`${y - 20}-03-01`, { cert: `${y - 20}-04-01`, extra: 'retain = true' });
const refunded = await dossier(`${y - 11}-03-01`, { cert: `${y - 11}-04-01`, pay: `${y - 9}-05-01` });
const cancelled = await dossier(`${y - 3}-03-01`, { status: 'cancelled' });
const cancelledPaid = await dossier(`${y - 3}-03-01`, { status: 'cancelled', pay: `${y - 3}-04-01` });
const cancelledBilled = await dossier(`${y - 3}-03-01`, { status: 'cancelled', extra: `billit_ref = 'F1'` });
const forgotten = await dossier(`${y - 3}-03-01`, { status: 'planned' });
is('term ends after the tenth full year', await expiry(lastDay.o), `${y}-01-01`);
is('a certificate one day later adds a year', await expiry(nextDay.o), `${y + 1}-01-01`);
const k0 = k;
is('new year starts in Brussels time', await expiry((await dossier(`${y - 5}-12-31 23:30+00`)).o), `${y + 7}-01-01`);
k = 200;
is('dispute has no end date', await one(`select private.order_expiry(o) from orders o where id = '${disputed.o}'`), null);
is('a later refund moves the term', await expiry(refunded.o), `${y + 2}-01-01`);
is('cancelled without result goes after a year', await expiry(cancelled.o), `${y - 2}-03-01`);
is('cancelled but paid stays ten years', await expiry(cancelledPaid.o), `${y + 8}-01-01`);
is('cancelled but invoiced stays ten years', await expiry(cancelledBilled.o), `${y + 8}-01-01`);
is('an open order is never cleaned up early', await expiry(forgotten.o), `${y + 8}-01-01`);

await db.exec(`insert into quote_requests (customer_type, services, name, email, property_street, property_postal_code, property_city, created_at, status) values
    ('private', '{epc}', 'oud', 'o@example.com', 'S', '2000', 'AA', now() - interval '13 months', 'new'),
    ('private', '{epc}', 'recent', 'r@example.com', 'S', '2000', 'AA', now() - interval '11 months', 'quoted'),
    ('private', '{epc}', 'spam', 's@example.com', 'S', '2000', 'AA', now() - interval '31 days', 'spam')`.replaceAll("'S', '2000'", "'S 1', '2000'"));
await db.exec(`insert into customers (id, type, name, email, created_at) values ('${id(901)}', 'private', 'Nieuw', 'nieuw@example.com', now());
  insert into customers (id, type, name, email, created_at) values ('${id(902)}', 'private', 'Oud', 'oud@example.com', now() - interval '2 years');
  insert into order_viewers values ('${nextDay.o}', '${id(902)}');
  insert into auth.users values ('${id(903)}', 'zelf@example.com'); update profiles set created_at = now() - interval '31 days' where id = '${id(903)}';
  update profiles set created_at = now() - interval '9 years' where id = '${admin}';
  insert into email_log (kind, recipient, created_at) values ('login_link', 'x@example.com', now() - interval '13 months'), ('login_link', 'x@example.com', now());
  insert into storage.objects (bucket_id, name, created_at) values ('client-files', 'los/half.pdf', now() - interval '2 days'), ('client-files', 'los/bezig.pdf', now()), ('ander', 'x', now() - interval '9 years');`);
const before = await count('orders');
await sees('preview shows orders, requests and logins that are due', 5, 'authenticated', admin, 'select * from retention_preview() where expires <= current_date');
is('looking deletes nothing', await count('orders'), before);

is('numbers of the run', await run(), { orders: 2, requests: 2, customers: 2, logins: 1, emails: 1 });
is('the right orders are left', (await db.query('select id from orders order by id')).rows.map((r) => r.id),
  [nextDay, disputed, refunded, cancelledPaid, cancelledBilled, forgotten, { o: id(k0 + 2) }].map((d) => d.o).sort());
is('nothing of the order is left', [await count('documents', `order_id = '${lastDay.o}'`), await count('payments', `order_id = '${lastDay.o}'`),
  await count('audit_log', `entity_id = '${lastDay.o}' or details->>'order_id' = '${lastDay.o}'`), await count('email_log', `recipient like 'k100%'`),
  await count('customers', `id = '${lastDay.c}'`), await count('auth.users', `id = '${lastDay.u}'`), await count('quote_requests', `email = 'k100@example.com'`)], [0, 0, 0, 0, 0, 0, 0]);
is('a property per remaining order', await count('properties'), 7);
is('admin, viewer and new customer stay', [await count('auth.users', `id = '${admin}'`), await count('customers', `name in ('Oud', 'Nieuw')`)], [1, 2]);
is('recent request stays', await count('quote_requests', `name in ('oud', 'recent', 'spam')`), 1);
is('files: the deleted order and the broken upload', (await db.query('select path from expired_files() order by path')).rows.map((r) => r.path), [`${lastDay.o}/a.pdf`, 'los/half.pdf']);
is('a second run finds nothing', await run(), { orders: 0, requests: 0, customers: 0, logins: 0, emails: 0 });
await db.exec(`update orders set retain = false where id = '${disputed.o}'`);
is('after the dispute it goes', (await run()).orders, 1);

console.log(`${n} access checks passed`);
