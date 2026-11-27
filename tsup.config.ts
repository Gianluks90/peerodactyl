import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { index: 'src/index.ts', angular: 'src/angular/index.ts' },
  format: ['esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2022'
})
