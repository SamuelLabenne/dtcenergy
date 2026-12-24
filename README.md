# DTC Energy website

Static site (Astro) on GitHub Pages, with Supabase for data, login and files.

```bash
npm install
npm run dev       # local site
npm run test:db   # runs the migrations in memory and checks access rules
npm run build     # type check and build
```

A push to `main` deploys. Settings come from environment variables, see
`.env.example`; the deploy reads them from the repository's Actions variables.

## Structure

- `src/config/site.ts`: name, phone, email and other business details
- `src/pages/index.astro`: homepage, for private and professional customers.
  `?voor=professioneel` opens the professional version directly.
- `src/pages/login.astro`, `admin.astro`, `portaal.astro`: login, admin screen and
  customer portal. The screens themselves are in `src/app`.
- `src/pages/betalen.astro`: payment page
- `supabase/functions/api`: quote requests, login links, payments (Mollie) and emails (Resend)
- `supabase/migrations`: database schema and access rules. All changes go here.

## Login and email

Login works with an emailed link, no passwords. The function only sends one to
addresses in `customers` or in `settings.admin_emails`. Sender, notification
address and site address are in the `settings` table; sent emails are in `email_log`.
The function needs two secrets (Supabase, Edge Functions, Secrets):
`RESEND_API_KEY` and `MOLLIE_API_KEY`.

## Payment

The admin confirms payer, method and price per order before uploading a certificate.

- Online (default for private payers): the certificate stays locked, the payer
  gets a link to `/betalen/` that works without login, and payment unlocks it.
- Invoice (default for professionals, made in Billit): open at once, unless the
  admin chose to hold it until the invoice is paid.

Mollie only tells us that something changed. The function then asks Mollie for the
payment, and `apply_payment` in the database decides whether the order unlocks.
Refunds are done in Mollie and show up in the order.

Only Mollie test keys are accepted, see `supabase/functions/api/mollie.ts`.

Without a key, `settings.demo_payments = true` turns on a fake checkout
(`/testbetaling/`) where anyone with a payment link picks the result. Demo only.

## Privacy and automatic deletion

`/privacy/`, `/cookies/`, `/voorwaarden/` and `/juridisch/`. A missing detail in `site.ts`
shows as `[detail]` and marks the page as a draft.

Every night the database deletes what is past its term (`private.delete_expired`), and the
function then deletes the files nothing refers to any more. The terms are in the
`retention` migration and on `/privacy/`: change both together. An order with a complaint
or dispute can be excluded in the admin screen, which also shows what goes in the next
90 days. `settings.api_url` must hold the address of the function.

Not covered: mailboxes, Resend, Mollie, Billit and the government databases.

GitHub Pages runs no server code. Payments, emails and other work that needs a
secret key belong in Supabase Edge Functions, never in this site.

This repository is public: no secrets and no customer data.

## Before go-live

- Business details, logo and certification numbers in `site.ts` and the page
- Legal pages: fill in the details in `site.ts` and have a lawyer check the texts. Sign the
  data processing agreements of Supabase, GitHub, Resend, Mollie and Billit.
- Spam protection on the quote form
- Domain: `SITE_URL`, `BASE_PATH=/` and DNS. Leave the existing mail (MX) records alone.
- Own Resend account and domain; the demo borrows another sending domain
- Fake checkout: turn off `settings.demo_payments`, remove `demo.ts`, `DemoCheckout.tsx` and `testbetaling.astro`
- Mollie: account of the business, live key, and remove the test key check
- Turn off public sign-ups in Supabase Auth (unused here)
- `PUBLIC_INDEXABLE=true`. Until then search engines are told to stay away.
- Hosting: check that the GitHub Pages terms fit a commercial site with payments

After go-live: sitemap, Search Console, SEO pages and Google Business Profile.
