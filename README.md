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
- `supabase/functions/api`: quote requests, login links and emails (Resend)
- `supabase/migrations`: database schema and access rules. All changes go here.

## Login and email

Login works with an emailed link, no passwords. The function only sends one to
addresses in `customers` or in `settings.admin_emails`. Sender, notification
address and site address are in the `settings` table; sent emails are in `email_log`.
The function needs one secret: `RESEND_API_KEY` (Supabase, Edge Functions, Secrets).

Uploading a certificate releases the order, so the customer can download it at
once. When online payment is added, remove that line in `add_certificate`.

GitHub Pages runs no server code. Payments, emails and other work that needs a
secret key belong in Supabase Edge Functions, never in this site.

This repository is public: no secrets and no customer data.

## Before go-live

- Business details, logo and certification numbers in `site.ts` and the page
- Privacy statement, and spam protection on the quote form
- Domain: `SITE_URL`, `BASE_PATH=/` and DNS. Leave the existing mail (MX) records alone.
- Own Resend account and domain; the demo borrows another sending domain
- Turn off public sign-ups in Supabase Auth (unused here)
- `PUBLIC_INDEXABLE=true`. Until then search engines are told to stay away.
- Hosting: check that the GitHub Pages terms fit a commercial site with payments

After go-live: sitemap, Search Console, SEO pages and Google Business Profile.
