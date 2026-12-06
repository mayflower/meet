import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [react(), tailwindcss()],
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  build: {
    target: 'es2022',
    outDir: 'dist/ui',
    emptyOutDir: true,
    rollupOptions: {
      input: 'src/ui/main.tsx',
      output: {
        entryFileNames: 'app.js',
        chunkFileNames: 'chunk-[name].js',
        assetFileNames: (assetInfo) => {
          if (assetInfo.name && assetInfo.name.endsWith('.css')) {
            return 'app.css';
          }
          return 'asset-[name][extname]';
        },
        codeSplitting: {
          minSize: 20000,
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules\/(react|react-dom|scheduler|@tanstack\/react-query)\//,
              priority: 25,
            },
            {
              name: 'vendor-astryx-table',
              test: /node_modules\/@astryxdesign\/core\/dist\/Table\//,
              priority: 22,
            },
            {
              name: 'vendor-astryx-overlays',
              test: /node_modules\/@astryxdesign\/core\/dist\/(Dialog|AlertDialog|CommandPalette|DropdownMenu|MoreMenu|Selector|Typeahead|Popover|Modal|Menu|ListBox|Tooltip|Overlay)\//,
              priority: 20,
            },
            {
              name: 'vendor-astryx-forms',
              test: /node_modules\/@astryxdesign\/core\/dist\/(TextInput|TextArea|Switch|FormLayout|SegmentedControl|CodeBlock|Collapsible|MetadataList)\//,
              priority: 18,
            },
            {
              name: 'vendor-astryx-core',
              test: /node_modules\/@astryxdesign\//,
              priority: 15,
            },
          ],
        },
      },
    },
  },
});
