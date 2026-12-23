-- Login by email link, uploads from both sides, and email bookkeeping.

-- Third certificate, next to EPC and asbestos.
alter type public.service_type add value 'electrical' before 'other';
alter table public.quote_requests drop constraint quote_requests_services_check;
alter table public.quote_requests add constraint quote_requests_services_check
  check (cardinality(services) between 1 and 4);

-- Customers may read their own row, so internal notes do not belong there.
alter table public.customers drop column notes;
-- A login belongs to a customer through the email address, so it must be unique.
create unique index customers_email_key on public.customers (lower(email));
alter table public.customers add constraint customers_email_clean
  check (email = lower(btrim(email)) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$');

-- Prices are agreed in the quote; empty means not set yet.
alter table public.order_items alter column price_cents drop not null;

create type public.document_kind as enum ('certificate', 'client_file');
alter table public.documents
  add column kind public.document_kind not null default 'certificate',
  add column uploaded_by uuid default auth.uid() references auth.users (id) on delete set null,
  add constraint documents_file_name_length check (char_length(file_name) between 1 and 200);
create index on public.documents (uploaded_by);

-- --------------------------------------------- settings and sent emails
create table public.settings (
  id boolean primary key default true check (id),
  site_url text not null,
  mail_from text not null,
  notify_email text not null,
  admin_emails text[] not null default '{}'
);
create table public.email_log (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('quote_request', 'login_link', 'document_ready')),
  recipient text not null,
  document_id uuid references public.documents (id) on delete set null,
  status text not null default 'sending' check (status in ('sending', 'sent', 'failed')),
  error text,
  created_at timestamptz not null default now()
);
create index on public.email_log (kind, created_at desc);
create index on public.email_log (document_id);

revoke all on public.settings, public.email_log from anon, authenticated;
grant all on public.settings, public.email_log to service_role;
grant usage, select on all sequences in schema public to service_role;
grant select on public.settings, public.email_log to authenticated;
alter table public.settings enable row level security;
alter table public.email_log enable row level security;
create policy "admin reads settings" on public.settings
  for select to authenticated using ((select private.is_admin()));
create policy "admin reads email log" on public.email_log
  for select to authenticated using ((select private.is_admin()));

-- The website form now goes through the edge function, which can limit abuse.
drop policy "visitors send requests" on public.quote_requests;
revoke insert (
  customer_type, services, name, company_name, vat_number, email, phone,
  property_street, property_postal_code, property_city, message
) on public.quote_requests from anon;

-- ------------------------------------------------------- login identity
-- Used by the edge function only. "trusted" means we linked this login
-- ourselves; an account somebody signed up on their own is never trusted.
create function public.login_identity(p_email text)
returns table (user_id uuid, trusted boolean)
language sql stable security definer set search_path = '' as $$
  select u.id, coalesce(p.role = 'admin' or p.customer_id is not null, false)
  from auth.users u left join public.profiles p on p.id = u.id
  where lower(u.email) = lower(btrim(p_email));
$$;
revoke all on function public.login_identity(text) from public, anon, authenticated;
grant execute on function public.login_identity(text) to service_role;

-- A changed address must not leave the old mailbox with access.
create function private.unlink_old_login() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.profiles set customer_id = null
  where customer_id = new.id and role = 'customer';
  return new;
end;
$$;
create trigger customer_email_changed
  after update of email on public.customers
  for each row when (old.email is distinct from new.email)
  execute function private.unlink_old_login();

-- -------------------------------------------------------- admin actions
-- These run with the caller's rights, so row level security still decides.
create function public.create_order(
  p_customer_id uuid, p_street text, p_postal_code text, p_city text,
  p_services public.service_type[], p_quote_request_id uuid default null
) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  v_property uuid;
  v_order uuid;
begin
  if not private.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  insert into public.properties (street, postal_code, city)
    values (p_street, p_postal_code, p_city) returning id into v_property;
  insert into public.orders (property_id, ordered_by, payer_id, quote_request_id, status)
    values (v_property, p_customer_id, p_customer_id, p_quote_request_id, 'planned')
    returning id into v_order;
  insert into public.order_items (order_id, service, description)
    select v_order, s, case s when 'epc' then 'EPC' when 'asbestos' then 'Asbestattest'
      when 'electrical' then 'Elektrische keuring' else 'Andere' end
    from unnest(p_services) s;
  return v_order;
end;
$$;

create function public.create_order_from_request(p_request_id uuid) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  r public.quote_requests;
  v_customer uuid;
  v_order uuid;
begin
  if not private.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  select * into r from public.quote_requests where id = p_request_id for update;
  if not found then
    raise exception 'request not found' using errcode = 'P0002';
  end if;
  select id into v_order from public.orders where quote_request_id = r.id limit 1;
  if v_order is not null then return v_order; end if;

  select id into v_customer from public.customers where lower(email) = lower(btrim(r.email));
  if v_customer is null then
    insert into public.customers (type, name, company_name, vat_number, email, phone)
      values (r.customer_type, r.name, r.company_name, r.vat_number, lower(btrim(r.email)), r.phone)
      returning id into v_customer;
  end if;
  v_order := public.create_order(
    v_customer, r.property_street, r.property_postal_code, r.property_city, r.services, r.id);
  update public.quote_requests set status = 'accepted', customer_id = v_customer where id = r.id;
  return v_order;
end;
$$;

-- No online payment yet: adding a certificate also releases the order. Once
-- payments exist, drop the released_at line and the lock works by itself.
create function public.add_certificate(p_order_id uuid, p_path text, p_file_name text) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare v_id uuid;
begin
  if not private.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  insert into public.documents (order_id, storage_path, file_name, kind)
    values (p_order_id, p_path, p_file_name, 'certificate') returning id into v_id;
  update public.orders set
    released_at = coalesce(released_at, now()),
    status = case when status in ('draft', 'planned', 'visited') then 'ready' else status end
  where id = p_order_id;
  return v_id;
end;
$$;

revoke all on function
  public.create_order(uuid, text, text, text, public.service_type[], uuid),
  public.create_order_from_request(uuid),
  public.add_certificate(uuid, text, text)
from public, anon;
grant execute on function
  public.create_order(uuid, text, text, text, public.service_type[], uuid),
  public.create_order_from_request(uuid),
  public.add_certificate(uuid, text, text)
to authenticated;

-- ------------------------------------------------------- customer files
-- Path is <order id>/<random name>. At most 50 files per order.
create function private.can_upload(path text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare v_order uuid;
begin
  if path !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[A-Za-z0-9._-]{1,80}$' then
    return false;
  end if;
  v_order := split_part(path, '/', 1)::uuid;
  return private.can_view_order(v_order)
    and exists (select 1 from public.orders where id = v_order and status not in ('completed', 'cancelled'))
    and (select count(*) from storage.objects o
         where o.bucket_id = 'client-files' and o.name like v_order::text || '/%') < 50;
end;
$$;

create function private.can_open_client_file(path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.documents d
    where d.storage_path = path and d.kind = 'client_file' and private.can_view_order(d.order_id)
  );
$$;

-- Certificates only: a customer file must never pass as an unlocked certificate.
create or replace function private.can_download(path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.documents d
    join public.orders o on o.id = d.order_id
    where d.storage_path = path
      and d.kind = 'certificate'
      and (o.paid_at is not null or o.released_at is not null)
      and private.can_view_order(o.id)
  );
$$;

create policy "customers add own files" on public.documents
  for insert to authenticated
  with check (
    kind = 'client_file'
    and uploaded_by = (select auth.uid())
    and split_part(storage_path, '/', 1) = order_id::text
    and private.can_upload(storage_path)
  );

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('client-files', 'client-files', false, 26214400,
  array['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

create policy "admin manages client files" on storage.objects
  for all to authenticated
  using (bucket_id = 'client-files' and (select private.is_admin()))
  with check (bucket_id = 'client-files' and (select private.is_admin()));
create policy "customers upload files" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'client-files' and private.can_upload(name));
create policy "customers open own files" on storage.objects
  for select to authenticated
  using (bucket_id = 'client-files' and private.can_open_client_file(name));

-- ------------------------------------------------------------ audit log
create function private.log_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'documents' then
    insert into public.audit_log (actor_id, action, entity, entity_id, details)
    values (auth.uid(),
      case tg_op when 'INSERT' then 'uploaded' else 'deleted' end, 'document',
      case tg_op when 'INSERT' then new.id else old.id end,
      case tg_op when 'INSERT'
        then jsonb_build_object('order_id', new.order_id, 'kind', new.kind)
        else jsonb_build_object('order_id', old.order_id, 'kind', old.kind) end);
  else
    insert into public.audit_log (actor_id, action, entity, entity_id, details)
    values (auth.uid(), 'access changed', 'order', new.id,
      jsonb_build_object('paid_at', new.paid_at, 'released_at', new.released_at));
  end if;
  return null;
end;
$$;
create trigger log_documents after insert or delete on public.documents
  for each row execute function private.log_change();
create trigger log_order_access after update of paid_at, released_at on public.orders
  for each row when (old.paid_at is distinct from new.paid_at or old.released_at is distinct from new.released_at)
  execute function private.log_change();

revoke all on all functions in schema private from public, anon;
grant execute on function private.can_upload(text), private.can_open_client_file(text) to authenticated;
