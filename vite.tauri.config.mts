import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

/**
 * The renderer's meta CSP is written for Electron (app-asset: images, Vite dev server). In the Rust build it stacks on top of the
 * tauri.conf.json CSP, so it must allow Tauri's IPC (ipc: / http://ipc.localhost) and asset: images, and drop the dev-server sources.
 */
const tauriCsp = (): Plugin => ({
  name: 'tauri-csp',
  apply: 'build',
  transformIndexHtml: (html) =>
    html.replace(' ws://localhost:* http://localhost:*', ' ipc: http://ipc.localhost').replace(' app-asset:', ' asset: http://asset.localhost')
})

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/renderer'),
  base: './',
  build: {
    outDir: resolve(import.meta.dirname, 'dist-renderer'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, 'src/renderer/index.html')
      }
    }
  },
  plugins: [react(), tailwindcss(), tauriCsp()]
})
