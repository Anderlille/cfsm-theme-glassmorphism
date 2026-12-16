import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

/**
 * CF-Server-Monitor theme build.
 *
 * CFSM only proxies a theme's `index.html` and `assets/` directory, so the build output
 * (`dist/`) contains exactly those two entries. Bundled images live in `public/assets/`.
 * Local development proxies `/api` (including the WebSocket) to a running CFSM Worker:
 *
 *   VITE_API_TARGET=https://your-worker.example.com bun run dev
 */

const devApiTarget = process.env.VITE_API_TARGET || 'http://127.0.0.1:8787'

function readThemeVersion(): string {
  const manifest = JSON.parse(readFileSync(resolve(__dirname, 'theme.json'), 'utf-8')) as { version?: unknown }
  return typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '0.0.0'
}

function readCommitHash(): string {
  if (process.env.GITHUB_SHA)
    return process.env.GITHUB_SHA.slice(0, 7)
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf-8' }).trim()
  }
  catch {
    return 'unknown'
  }
}

export default defineConfig({
  base: '/',
  define: {
    __BUILD_VERSION__: JSON.stringify(readThemeVersion()),
    __BUILD_GIT_HASH__: JSON.stringify(readCommitHash()),
  },
  plugins: [
    vue(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '0.0.0.0',
    proxy: {
      '/api': {
        target: devApiTarget,
        changeOrigin: true,
        ws: true,
      },
      '/flags': {
        target: devApiTarget,
        changeOrigin: true,
      },
      '/favicon.ico': {
        target: devApiTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    emptyOutDir: true,
    target: ['es2018', 'safari15.4'],
    cssTarget: 'safari15.4',
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks: {
          'vue-vendor': ['vue', 'vue-router', 'pinia'],
          'echarts': ['echarts', 'vue-echarts'],
          'globe': ['globe.gl', 'three'],
          'reka-ui': ['reka-ui'],
          'vueuse': ['@vueuse/core'],
          'v3-services': [
            './src/services/history.service.ts',
            './src/services/metrics.service.ts',
            './src/services/request.service.ts',
            './src/services/cache.service.ts',
            './src/utils/osImageHelper.ts',
            './src/utils/metricSeries.ts',
            './src/composables/useNodePingDisplay.ts',
          ],
        },
      },
    },
  },
})
