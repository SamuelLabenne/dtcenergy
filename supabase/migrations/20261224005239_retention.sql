-- Automatic deletion once a retention term has passed. The terms are explained
-- to visitors in src/pages/privacy.astro: change both together.
--
--   Order with everything in it  end of the 10th year after the last activity
--                                (invoices: art. 60 WBTW and 315 WIB 92,
--                                 EPC project file: 10 years, claims: 10 years)
--   Cancelled before any result  12 months
--   Request without an order     12 months, spam 30 days
--   Customer without orders      12 months, with the login
--   Login without a customer     30 days
--   Sent email log               12 months, payment emails stay with the order

alter table public.orders add column retain boolean not null default false; -- complaint or dispute: never delete
alter table public.settings add column api_url text; -- address of the edge function, for the nightly file cleanup

create table public.retention_runs (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  deleted jsonb not null, -- numbers only, no personal data
  files int
);
revoke all on public.retention_runs from anon, authenticated;
grant all on public.retention_runs to service_role;
grant usage, select on all sequences in schema public to service_role;
grant select on public.retention_runs to authenticated;
alter table public.retention_runs enable row level security;
create policy "admin reads runs" on public.retention_runs
  for select to authenticated using ((select private.is_admin()));

-- First day on which an order may be deleted. Null: keep.
create function private.order_expiry(o public.orders) returns date
language sql stable security definer set search_path = '' as $$
  select case
    when o.retain then null
    when o.status in ('draft', 'cancelled') and o.paid_at is null and o.released_at is null and o.billit_ref is null
      and not exists (select 1 from public.documents d where d.order_id = o.id and d.kind = 'certificate')
      and not exists (select 1 from public.payments p where p.order_id = o.id and p.status in ('paid', 'refunded'))
      then (a.last + interval '12 months')::date
    else make_date(extract(year from a.last)::int + 11, 1, 1)
  end
  from (select greatest(
    o.created_at, o.visit_at, o.paid_at, o.released_at,
    (select max(d.uploaded_at) from public.documents d where d.order_id = o.id),
    (select max(p.updated_at) from public.payments p where p.order_id = o.id)
  ) at time zone 'Europe/Brussels' as last) a;
$$;

-- Everything that is due on a given day. Used for the deletion itself and for
-- the preview in the admin screen, so the two can never differ.
create function private.due(p_on date)
returns table (kind text, id uuid, label text, expires date)
language sql stable security definer set search_path = '' as $$
  select * from (
    select 'order', o.id, 'Dossier ' || o.number, private.order_expiry(o) from public.orders o
    union all
    select 'request', r.id, 'Aanvraag van ' || r.name,
      (r.created_at + case r.status when 'spam' then interval '30 days' else interval '12 months' end)::date
      from public.quote_requests r
      where not exists (select 1 from public.orders o where o.quote_request_id = r.id)
    union all
    select 'customer', c.id, 'Klant ' || c.name, (c.created_at + interval '12 months')::date
      from public.customers c
      where not exists (select 1 from public.orders o where c.id in (o.ordered_by, o.payer_id))
        and not exists (select 1 from public.order_viewers v where v.customer_id = c.id)
        and not exists (select 1 from public.quote_requests r
          where r.customer_id = c.id and r.created_at > now() - interval '12 months')
    union all
    select 'login', p.id, 'Login zonder klant', (p.created_at + interval '30 days')::date
      from public.profiles p where p.role = 'customer' and p.customer_id is null
  ) d (kind, id, label, expires)
  where d.expires <= p_on;
$$;

create function private.delete_expired() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  today date := (now() at time zone 'Europe/Brussels')::date;
  v_orders uuid[];
  v_ids uuid[];
  v_requests uuid[];
  v_properties uuid[];
  n int;
  result jsonb := '{}';
begin
  -- Orders first: requests and customers only become free once these are gone.
  select coalesce(array_agg(id), '{}') into v_orders from private.due(today) where kind = 'order';
  perform 1 from public.orders where id = any (v_orders) for update;
  -- Look again under the lock: "keep" may have been switched on just now.
  select coalesce(array_agg(o.id), '{}'), coalesce(array_agg(o.quote_request_id) filter (where o.quote_request_id is not null), '{}'),
      coalesce(array_agg(o.property_id), '{}')
    into v_orders, v_requests, v_properties
    from public.orders o where o.id = any (v_orders) and private.order_expiry(o) <= today;
  delete from public.email_log where order_id = any (v_orders)
    or document_id in (select id from public.documents where order_id = any (v_orders));
  delete from public.payments where order_id = any (v_orders);
  delete from public.documents where order_id = any (v_orders); -- the files follow, see expired_files
  delete from public.audit_log where entity_id = any (v_orders) or details ->> 'order_id' = any (v_orders::text[]);
  delete from public.orders where id = any (v_orders);
  delete from public.quote_requests r where r.id = any (v_requests)
    and not exists (select 1 from public.orders o where o.quote_request_id = r.id);
  delete from public.properties p where p.id = any (v_properties)
    and not exists (select 1 from public.orders o where o.property_id = p.id);
  result := result || jsonb_build_object('orders', cardinality(v_orders));

  delete from public.quote_requests where id in (select id from private.due(today) where kind = 'request');
  get diagnostics n = row_count;
  result := result || jsonb_build_object('requests', n);

  select coalesce(array_agg(id), '{}') into v_ids from private.due(today) where kind = 'customer';
  delete from public.email_log where recipient in (select email from public.customers where id = any (v_ids));
  delete from auth.users where id in (select id from public.profiles where customer_id = any (v_ids) and role = 'customer');
  delete from public.customers where id = any (v_ids);
  result := result || jsonb_build_object('customers', cardinality(v_ids));

  delete from auth.users where id in (select id from private.due(today) where kind = 'login');
  get diagnostics n = row_count;
  result := result || jsonb_build_object('logins', n);

  delete from public.email_log where created_at < now() - interval '12 months'
    and (kind <> 'payment_received' or order_id is null);
  get diagnostics n = row_count;
  result := result || jsonb_build_object('emails', n);

  delete from public.audit_log where created_at < now() - interval '11 years';
  insert into public.retention_runs (deleted) values (result);
  return result;
end;
$$;

-- Files that no order refers to any more: of deleted orders and of uploads that
-- broke off halfway. Files can only be deleted through the storage API, so the
-- edge function asks for this list every night. A day's margin for uploads that
-- are still running.
create function public.expired_files() returns table (bucket text, path text)
language sql stable security definer set search_path = '' as $$
  select o.bucket_id, o.name from storage.objects o
  where o.bucket_id in ('certificates', 'client-files')
    and o.created_at < now() - interval '1 day'
    and not exists (select 1 from public.documents d where d.storage_path = o.name)
  limit 500;
$$;
create function public.files_deleted(p_count int) returns void
language sql security definer set search_path = '' as $$
  update public.retention_runs set files = coalesce(files, 0) + p_count
  where id = (select max(id) from public.retention_runs);
$$;

-- What the admin sees: everything that goes in the next 90 days.
create function public.retention_preview()
returns table (kind text, id uuid, label text, expires date)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  return query select * from private.due(current_date + 90) d order by d.expires, d.label;
end;
$$;
create function public.order_delete_date(p_order_id uuid) returns date
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  return (select private.order_expiry(o) from public.orders o where o.id = p_order_id);
end;
$$;

revoke all on function private.order_expiry(public.orders), private.due(date), private.delete_expired() from public, anon, authenticated;
revoke all on function public.expired_files(), public.files_deleted(int), public.retention_preview(), public.order_delete_date(uuid)
  from public, anon, authenticated;
grant execute on function public.expired_files(), public.files_deleted(int) to service_role;
grant execute on function public.retention_preview(), public.order_delete_date(uuid) to authenticated;

-- Every night. Skipped in the tests, which have no scheduler.
do $do$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    create extension if not exists pg_net with schema extensions;
    perform cron.schedule('retention', '30 1 * * *', 'select private.delete_expired()');
    perform cron.schedule('retention-files', '45 1 * * *', $$
      select net.http_post(url := api_url || '/cleanup', body := '{}'::jsonb, timeout_milliseconds := 30000)
      from public.settings where api_url is not null $$);
    perform cron.schedule('retention-cron-log', '0 2 * * *',
      $$delete from cron.job_run_details where end_time < now() - interval '30 days'$$);
  end if;
end $do$;
