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
  create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text);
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
const cert = `select add_certificate('${order}', '${order}/new.pdf', 'new.pdf')`;
await denied('A cannot add a certificate', 'authenticated', a, cert);
await denied('A cannot create an order', 'authenticated', a, `select create_order('${custA}', 'S 1', '2000', 'A', '{epc}')`);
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

// Logins
const trusted = (mail) => `select * from login_identity('${mail}') where trusted`;
await denied('A cannot look up logins', 'authenticated', a, trusted('a@example.com'));
await sees('linked login is trusted', 1, 'service_role', null, trusted('A@example.com'));
await sees('own sign-up is not trusted', 0, 'service_role', null, trusted('x@example.com'));
await db.exec(`update customers set email = 'new@example.com' where id = '${custA}'`);
await sees('old mailbox loses access', 0, 'authenticated', a, 'select * from orders');

console.log(`${n} access checks passed`);
