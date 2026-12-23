-- DTC Energy: foundation schema.
-- Every table has row level security. Customers can only read; all changes go
-- through the admin, or through server code using the secret key.

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

-- ---------------------------------------------------------------- types
create type public.customer_type as enum ('private', 'professional');
create type public.user_role as enum ('customer', 'admin');
create type public.service_type as enum ('epc', 'asbestos', 'other');
create type public.quote_status as enum ('new', 'contacted', 'quoted', 'accepted', 'declined', 'spam');
create type public.order_status as enum ('draft', 'planned', 'visited', 'ready', 'completed', 'cancelled');
create type public.payment_status as enum ('open', 'paid', 'failed', 'expired', 'cancelled', 'refunded');

-- --------------------------------------------------------------- tables
create table public.customers (
  id uuid primary key default gen_random_uuid(),
  type public.customer_type not null,
  name text not null,
  company_name text,
  vat_number text,
  email text not null,
  phone text,
  street text,
  postal_code text,
  city text,
  notes text,
  created_at timestamptz not null default now()
);

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  role public.user_role not null default 'customer',
  customer_id uuid references public.customers (id) on delete set null,
  created_at timestamptz not null default now()
);

create table public.properties (
  id uuid primary key default gen_random_uuid(),
  street text not null,
  postal_code text not null,
  city text not null,
  build_year int check (build_year between 1000 and 2100),
  created_at timestamptz not null default now()
);

-- Requests from the public website. Length limits matter: anyone can post here.
create table public.quote_requests (
  id uuid primary key default gen_random_uuid(),
  customer_type public.customer_type not null,
  services public.service_type[] not null check (cardinality(services) between 1 and 3),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  company_name text check (char_length(company_name) <= 160),
  vat_number text check (char_length(vat_number) <= 20),
  email text not null check (char_length(email) <= 254 and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  phone text check (char_length(phone) <= 40),
  property_street text not null check (char_length(btrim(property_street)) between 2 and 160),
  property_postal_code text not null check (property_postal_code ~ '^[1-9][0-9]{3}$'),
  property_city text not null check (char_length(btrim(property_city)) between 2 and 80),
  message text check (char_length(message) <= 2000),
  status public.quote_status not null default 'new',
  customer_id uuid references public.customers (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint professional_has_company check (
    customer_type = 'private' or char_length(btrim(coalesce(company_name, ''))) >= 2
  )
);

-- Who ordered, who pays and who may view are kept apart: an estate agent can
-- order while the owner pays.
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  number bigint generated always as identity unique,
  quote_request_id uuid references public.quote_requests (id) on delete set null,
  property_id uuid not null references public.properties (id) on delete restrict,
  ordered_by uuid not null references public.customers (id) on delete restrict,
  payer_id uuid not null references public.customers (id) on delete restrict,
  status public.order_status not null default 'draft',
  amount_cents int not null default 0 check (amount_cents >= 0),
  billit_ref text,
  visit_at timestamptz,
  paid_at timestamptz,
  released_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  service public.service_type not null,
  description text not null,
  price_cents int not null check (price_cents >= 0)
);

create table public.order_viewers (
  order_id uuid not null references public.orders (id) on delete cascade,
  customer_id uuid not null references public.customers (id) on delete cascade,
  primary key (order_id, customer_id)
);

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete restrict,
  storage_path text not null unique,
  file_name text not null,
  uploaded_at timestamptz not null default now()
);

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete restrict,
  mollie_payment_id text unique,
  status public.payment_status not null default 'open',
  amount_cents int not null check (amount_cents > 0),
  created_at timestamptz not null default now()
);

create table public.audit_log (
  id bigint generated always as identity primary key,
  actor_id uuid,
  action text not null,
  entity text not null,
  entity_id uuid,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create index on public.profiles (customer_id);
create index on public.quote_requests (created_at desc);
create index on public.quote_requests (customer_id);
create index on public.orders (quote_request_id);
create index on public.orders (property_id);
create index on public.orders (ordered_by);
create index on public.orders (payer_id);
create index on public.order_items (order_id);
create index on public.order_viewers (customer_id);
create index on public.documents (order_id);
create index on public.payments (order_id);

-- ------------------------------------------------------- access helpers
create function private.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and role = 'admin'
  );
$$;

create function private.my_customer_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select customer_id from public.profiles where id = (select auth.uid());
$$;

create function private.can_view_order(target uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.orders o
    where o.id = target
      and o.status <> 'draft'
      and (
        private.my_customer_id() in (o.ordered_by, o.payer_id)
        or exists (
          select 1 from public.order_viewers v
          where v.order_id = o.id and v.customer_id = private.my_customer_id()
        )
      )
  );
$$;

-- The document lock: a file opens only when its order is paid or released.
create function private.can_download(path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.documents d
    join public.orders o on o.id = d.order_id
    where d.storage_path = path
      and (o.paid_at is not null or o.released_at is not null)
      and private.can_view_order(o.id)
  );
$$;

create function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id) values (new.id);
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();

revoke all on all functions in schema private from public, anon;
grant execute on function
  private.is_admin(), private.my_customer_id(),
  private.can_view_order(uuid), private.can_download(text)
to authenticated;

-- ------------------------------------------------- grants and policies
revoke all on all tables in schema public from anon, authenticated;
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

alter table public.customers enable row level security;
alter table public.profiles enable row level security;
alter table public.properties enable row level security;
alter table public.quote_requests enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.order_viewers enable row level security;
alter table public.documents enable row level security;
alter table public.payments enable row level security;
alter table public.audit_log enable row level security;

grant select, insert, update, delete on
  public.customers, public.profiles, public.properties, public.quote_requests,
  public.orders, public.order_items, public.order_viewers, public.documents,
  public.payments
to authenticated;
grant select on public.audit_log to authenticated;

-- Visitors may only send a request, and only these columns.
grant insert (
  customer_type, services, name, company_name, vat_number, email, phone,
  property_street, property_postal_code, property_city, message
) on public.quote_requests to anon;

create policy "visitors send requests" on public.quote_requests
  for insert to anon with check (status = 'new' and customer_id is null);

create policy "admin manages requests" on public.quote_requests
  for all to authenticated
  using ((select private.is_admin())) with check ((select private.is_admin()));

create policy "read own customer" on public.customers
  for select to authenticated
  using ((select private.is_admin()) or id = (select private.my_customer_id()));
create policy "read own profile" on public.profiles
  for select to authenticated
  using ((select private.is_admin()) or id = (select auth.uid()));
create policy "read own orders" on public.orders
  for select to authenticated
  using ((select private.is_admin()) or private.can_view_order(id));
create policy "read own order items" on public.order_items
  for select to authenticated
  using ((select private.is_admin()) or private.can_view_order(order_id));
create policy "read own documents" on public.documents
  for select to authenticated
  using ((select private.is_admin()) or private.can_view_order(order_id));
create policy "read own properties" on public.properties
  for select to authenticated
  using (
    (select private.is_admin())
    or exists (select 1 from public.orders o where o.property_id = properties.id)
  );
create policy "admin reads viewers" on public.order_viewers
  for select to authenticated using ((select private.is_admin()));
create policy "admin reads payments" on public.payments
  for select to authenticated using ((select private.is_admin()));
create policy "admin reads audit log" on public.audit_log
  for select to authenticated using ((select private.is_admin()));

do $$
declare t text;
begin
  foreach t in array array[
    'customers', 'profiles', 'properties', 'orders', 'order_items',
    'order_viewers', 'documents', 'payments'
  ] loop
    execute format('create policy "admin inserts" on public.%I for insert to authenticated with check ((select private.is_admin()))', t);
    execute format('create policy "admin updates" on public.%I for update to authenticated using ((select private.is_admin())) with check ((select private.is_admin()))', t);
    execute format('create policy "admin deletes" on public.%I for delete to authenticated using ((select private.is_admin()))', t);
  end loop;
end $$;

-- ------------------------------------------------------ certificate files
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('certificates', 'certificates', false, 26214400, array['application/pdf']);

create policy "admin manages certificates" on storage.objects
  for all to authenticated
  using (bucket_id = 'certificates' and (select private.is_admin()))
  with check (bucket_id = 'certificates' and (select private.is_admin()));
create policy "customers open unlocked certificates" on storage.objects
  for select to authenticated
  using (bucket_id = 'certificates' and private.can_download(name));
