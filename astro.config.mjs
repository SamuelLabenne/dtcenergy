// @ts-check
import { defineConfig } from 'astro/config';
import preact from '@astrojs/preact';

// Demo address. At go-live: SITE_URL=https://dtcenergy.be and BASE_PATH=/
export default defineConfig({
  site: process.env.SITE_URL || 'https://samuellabenne.github.io',
  base: process.env.BASE_PATH || '/dtcenergy',
  integrations: [preact()],
  devToolbar: { enabled: false },
});
