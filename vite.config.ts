/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// GitHub Pages serves a project site from /<repo-name>/ (case-sensitive).
const base = '/OxyCost/'

export default defineConfig({
  // Same browser support as before Vite 8 (its newer default drops older browsers).
  build: { target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'] },
  base,
  plugins: [react()],
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
  },
})
