import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    // Main bundle (full SDK with React)
    index: 'src/index.ts',
    // React-only bundle (provider, hooks)
    'react/index': 'src/react/index.ts',
    // Core-only bundle (XMPPClient and the stores its default bindings update)
    'core/index': 'src/core/index.ts',
    // Standalone stores bundle (separate instances from the core client)
    'stores/index': 'src/stores/index.ts',
    // Demo bundle (dev-only DemoClient + seed helpers)
    'demo/index': 'src/demo/index.ts',
    // Cache bundle (low-level IndexedDB escape hatch)
    'cache/index': 'src/cache/index.ts',
    // Raw XMPP bundle (namespaces, stanza builder, wire parsers — escape hatch)
    'xmpp/index': 'src/xmpp/index.ts',
  },
  format: ['cjs', 'esm'],
  dts: {
    compilerOptions: {
      // Use build config that excludes test files
    }
  },
  tsconfig: './tsconfig.build.json',
  splitting: false,
  sourcemap: true,
  clean: true,
  external: ['react', 'zustand', 'xstate', '@xstate/react'],
  treeshake: true,
  minify: false,
  esbuildOptions(options) {
    options.jsx = 'automatic'
  },
})
