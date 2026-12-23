// Runs the migrations in an in-memory Postgres and checks who can see what.
// The auth and storage schemas are minimal stand-ins for the Supabase ones.
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const db = new PGlite();
await db.exec(`
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth; create schema storage;
  create table auth.users (id uuid primary key);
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
  insert into auth.users values ('${admin}'), ('${a}'), ('${b}'), ('${stranger}');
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
await sees('visitor can send a request', 1, 'anon', null, request());
await denied('visitor cannot set the status', 'anon', null, request(', status', `, 'accepted'`));
await denied('professional needs a company', 'anon', null, request('', '', 'professional'));
await denied('visitor cannot read requests', 'anon', null, 'select * from quote_requests');
for (const t of ['customers', 'profiles', 'orders', 'documents', 'payments', 'audit_log'])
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

console.log(`${n} access checks passed`);
