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
- `src/scripts/quote.ts`: sends a quote request to Supabase
- `supabase/migrations`: database schema and access rules. All changes go here.

GitHub Pages runs no server code. Payments, emails and other work that needs a
secret key belong in Supabase Edge Functions, never in this site.

This repository is public: no secrets and no customer data.

## Before go-live

- Business details, logo and certification numbers in `site.ts` and the page
- Privacy statement, and spam protection on the quote form
- Domain: `SITE_URL`, `BASE_PATH=/` and DNS. Leave the existing mail (MX) records alone.
- `PUBLIC_INDEXABLE=true`. Until then search engines are told to stay away.
- Hosting: check that the GitHub Pages terms fit a commercial site with payments

After go-live: sitemap, Search Console, SEO pages and Google Business Profile.
