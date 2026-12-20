import {defineConfig} from 'vite';
export default defineConfig({
  resolve:{dedupe:['react','react-dom']},
  build:{outDir:'dist-avatar',copyPublicDir:false,
    lib:{entry:'src/avatarFrontend.tsx',formats:['es'],fileName:'avatarFrontend'},
    rollupOptions:{external:['react','react/jsx-runtime','react-dom/client']},
  },
});
