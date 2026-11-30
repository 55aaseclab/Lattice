import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig(({ mode }) => {
  const bitos = mode === 'bitos';
  const managed = mode === 'praxis';
  const decks = resolve('decks');
  return {
    base: bitos ? '/apps/lattice/' : managed ? '/apps/slides/_business/' : './',
    ...(bitos ? { publicDir: false } : {}),
    define: {
      ...(bitos ? { 'import.meta.env.LATTICE_BITOS': 'true' } : {}),
      ...(managed ? { 'import.meta.env.PRAXIS_SLIDES_API_BASE': JSON.stringify('/apps/slides/') } : {}),
    },
    plugins: managed || bitos ? [{
      name: 'public-business-catalog',
      enforce: 'pre',
      load(file) {
        if (file === resolve(decks, 'registry.js')) return "import '@55aaseclab/lattice-runtime/themes/simple-light/styles.css';export const deckRegistry={};export const deckList=[];";
        if (file === resolve('src/presentation-decks.js')) return 'export const v2DeckRegistry={};';
        if (file.startsWith(decks + '/')) throw new Error('The managed viewer cannot bundle private decks.');
      },
    }] : [],
    build: {
      outDir: bitos ? 'dist-bitos' : managed ? 'dist-business' : 'dist',
      // Keep the KaTeX fallback fonts compatible with the BitOS static proxy.
      ...(bitos ? { assetsInlineLimit: file => file.endsWith('.ttf') || undefined } : {}),
    },
  };
});
