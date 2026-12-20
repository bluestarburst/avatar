import { defineConfig } from 'vite';
// The ignored local QA model must never enter a distribution.
export default defineConfig({ build: { copyPublicDir: false } });
