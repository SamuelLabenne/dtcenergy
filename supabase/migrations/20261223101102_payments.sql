-- Online payment for private payers, invoice (made in Billit) for professionals.

create type public.billing_method as enum ('online', 'invoice');

alter table public.orders
  add column billing public.billing_method not null default 'invoice',
  -- Invoice only: keep the certificate locked until the invoice is paid.
  add column hold boolean not null default false,
  -- Set when the admin has checked payer, method and price.
  add column billing_confirmed_at timestamptz;
update public.orders o set billing = 'online'
  from public.customers c where c.id = o.payer_id and c.type = 'private';

alter table public.payments
  add column checkout_url text,
  add column refunded_cents int not null default 0 check (refunded_cents >= 0),
  add column updated_at timestamptz not null default now();

-- The secret part of the payment page address. Server only: whoever ordered
-- can read the order, but should not be handed the payer's link.
create table public.payment_links (
  order_id uuid primary key references public.orders (id) on delete cascade,
  token text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  created_at timestamptz not null default now()
);
revoke all on public.payment_links from anon, authenticated;
grant all on public.payment_links to service_role;
grant delete on public.payment_links to authenticated;
alter table public.payment_links enable row level security;
create policy "admin deletes links" on public.payment_links
  for delete to authenticated using ((select private.is_admin()));
grant select (order_id) on public.payment_links to authenticated;
create policy "admin sees which orders have a link" on public.payment_links
  for select to authenticated using ((select private.is_admin()));

alter table public.email_log add column order_id uuid references public.orders (id) on delete set null;
update public.email_log e set order_id = d.order_id from public.documents d where d.id = e.document_id;
create index on public.email_log (order_id);
alter table public.email_log drop constraint email_log_kind_check;
alter table public.email_log add constraint email_log_kind_check check (kind in (
  'quote_request', 'login_link', 'document_ready', 'payment_request', 'payment_waiting', 'payment_received'));
-- Mollie may report the same payment several times: confirm only once.
create unique index email_log_payment_received_once
  on public.email_log (order_id, recipient) where kind = 'payment_received' and status <> 'failed';

-- ------------------------------------------------------- admin actions
create or replace function public.create_order(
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
  insert into public.orders (property_id, ordered_by, payer_id, quote_request_id, status, billing)
    select v_property, c.id, c.id, p_quote_request_id, 'planned',
      case c.type when 'private' then 'online' else 'invoice' end::public.billing_method
    from public.customers c where c.id = p_customer_id
    returning id into v_order;
  if v_order is null then
    raise exception 'customer not found' using errcode = 'P0002';
  end if;
  insert into public.order_items (order_id, service, description)
    select v_order, s, case s when 'epc' then 'EPC' when 'asbestos' then 'Asbestattest'
      when 'electrical' then 'Elektrische keuring' else 'Andere' end
    from unnest(p_services) s;
  return v_order;
end;
$$;

create function public.set_billing(
  p_order_id uuid, p_payer_id uuid, p_billing public.billing_method, p_amount_cents int, p_hold boolean
) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  o public.orders;
  v_hold boolean := p_hold and p_billing = 'invoice';
  v_open boolean := p_billing = 'invoice' and not p_hold;
  v_was_open boolean;
begin
  if not private.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  if p_billing = 'online' and coalesce(p_amount_cents, 0) < 100 then
    raise exception 'online payment needs a price' using errcode = '23514';
  end if;
  if (o.payer_id, o.billing, o.amount_cents) is distinct from (p_payer_id, p_billing, coalesce(p_amount_cents, 0)) then
    delete from public.payment_links where order_id = o.id;
  end if;
  v_was_open := o.billing = 'invoice' and not o.hold;
  update public.orders set
    payer_id = p_payer_id, billing = p_billing, hold = v_hold,
    amount_cents = coalesce(p_amount_cents, 0), billing_confirmed_at = now(),
    -- Only a change of method moves the lock, so a manual release survives.
    released_at = case
      when v_open = v_was_open then released_at
      when v_open and exists (
        select 1 from public.documents d where d.order_id = o.id and d.kind = 'certificate'
      ) then coalesce(released_at, now())
      else null end
  where id = o.id;
end;
$$;

-- Opens at once for invoices, stays locked for online payment.
create or replace function public.add_certificate(p_order_id uuid, p_path text, p_file_name text) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  o public.orders;
  v_id uuid;
begin
  if not private.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  if o.billing_confirmed_at is null then
    raise exception 'confirm payer and price first' using errcode = '23514';
  end if;
  insert into public.documents (order_id, storage_path, file_name, kind)
    values (p_order_id, p_path, p_file_name, 'certificate') returning id into v_id;
  update public.orders set
    released_at = case when billing = 'invoice' and not hold then coalesce(released_at, now()) else released_at end,
    status = case when status in ('draft', 'planned', 'visited') then 'ready' else status end
  where id = p_order_id;
  return v_id;
end;
$$;

-- Bank transfer or cash, entered by hand.
create function public.mark_paid(p_order_id uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare o public.orders;
begin
  if not private.is_admin() then
    raise exception 'admin only' using errcode = '42501';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  if o.paid_at is not null then return; end if;
  if o.amount_cents > 0 then
    insert into public.payments (order_id, status, amount_cents) values (o.id, 'paid', o.amount_cents);
  end if;
  update public.orders set paid_at = now(), billing_confirmed_at = coalesce(billing_confirmed_at, now()) where id = o.id;
end;
$$;

revoke all on function
  public.set_billing(uuid, uuid, public.billing_method, int, boolean), public.mark_paid(uuid)
from public, anon;
grant execute on function
  public.set_billing(uuid, uuid, public.billing_method, int, boolean), public.mark_paid(uuid)
to authenticated;

-- After payment, who paid and how much is history.
create function private.freeze_paid_order() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (old.payer_id, old.billing, old.amount_cents) is distinct from (new.payer_id, new.billing, new.amount_cents) then
    raise exception 'order is already paid' using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger freeze_paid_order before update on public.orders
  for each row when (old.paid_at is not null)
  execute function private.freeze_paid_order();
revoke all on function private.freeze_paid_order() from public, anon;

-- ------------------------------------------------------ Mollie, server only
-- Records what Mollie says about a payment and unlocks the order when the full
-- amount came in. Safe to call any number of times.
create function public.apply_payment(
  p_mollie_id text, p_status public.payment_status, p_amount_cents int, p_refunded_cents int
) returns table (order_id uuid, unlocked boolean)
language plpgsql security definer set search_path = '' as $$
declare
  p public.payments;
  o public.orders;
begin
  select * into p from public.payments where mollie_payment_id = p_mollie_id;
  if not found then return; end if;
  select * into o from public.orders where id = p.order_id for update;
  select * into p from public.payments where id = p.id for update;

  -- Late or repeated messages never turn a paid payment back.
  if not (p.status in ('paid', 'refunded') and p_status not in ('paid', 'refunded')) then
    update public.payments set
      status = case when p_status = 'paid' and p_refunded_cents >= p_amount_cents then 'refunded' else p_status end,
      refunded_cents = p_refunded_cents, updated_at = now()
    where id = p.id returning * into p;
  end if;

  if p.status = 'paid' and p_amount_cents = p.amount_cents and p.amount_cents = o.amount_cents and o.paid_at is null then
    update public.orders set paid_at = now() where id = o.id returning * into o;
  end if;
  return query select o.id, p.status = 'paid' and p.amount_cents = o.amount_cents and o.paid_at is not null;
end;
$$;
revoke all on function public.apply_payment(text, public.payment_status, int, int) from public, anon, authenticated;
grant execute on function public.apply_payment(text, public.payment_status, int, int) to service_role;
