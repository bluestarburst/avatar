import { defineConfig } from 'vite';
export default defineConfig({
  resolve: { dedupe: ['react', 'react-dom'] },
  build: {
    outDir: 'dist-extension', copyPublicDir: false,
    lib: { entry: 'src/desktopExtension.tsx', formats: ['es'], fileName: 'desktopExtension' },
    rollupOptions: { external: ['react', 'react/jsx-runtime', 'react-dom/client'] },
  },
});
