import { resolve } from 'node:path';
import { defineConfig, mergeConfig } from 'vite';
import upstream from '../../apps/desktop/vite.config.js';
export default mergeConfig(upstream,defineConfig({
  root:resolve(import.meta.dirname,'derivative'),
  // No implicit consumption of the baseline .env; product public configuration is separate.
  envDir:resolve(import.meta.dirname,'derivative/public-config'),
  server:{port:1438,strictPort:true},
  resolve:{dedupe:['react','react-dom'],alias:[
    {find:/^@assistant\/core\/presentation$/,replacement:resolve(import.meta.dirname,'../../packages/core/src/presentation.ts')},
  ]},
  build:{outDir:resolve(import.meta.dirname,'dist-desktop'),copyPublicDir:false,emptyOutDir:true},
}));
