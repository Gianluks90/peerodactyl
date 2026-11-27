import { defineConfig } from 'vite'

export default defineConfig({
  // Relative asset paths: the demo works under any URL, including
  // https://<user>.github.io/<repo>/ without hardcoding the repo name.
  base: './',
  build: {
    outDir: '../demo-dist',
    emptyOutDir: true
  }
})
