// @ts-check
import { defineConfig } from 'astro/config';

// Demo address. At go-live: SITE_URL=https://dtcenergy.be and BASE_PATH=/
export default defineConfig({
  site: process.env.SITE_URL || 'https://samuellabenne.github.io',
  base: process.env.BASE_PATH || '/dtcenergy',
  devToolbar: { enabled: false },
});
