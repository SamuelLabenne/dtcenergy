-- Demo only: a fake checkout instead of Mollie. Off unless switched on by hand,
-- and ignored as soon as MOLLIE_API_KEY is set.
alter table public.settings add column demo_payments boolean not null default false;
