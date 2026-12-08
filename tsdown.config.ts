import { defineConfig } from 'tsdown'

// Entry points:
// - `.`: browser-safe wire format, messages and period math (no Node, no framework runtime);
// - `./server`: definitions, the aggregate engine and the HTTP handler (framework query builder);
// - `./provider`, `./installer`, `./commands`: the Strutvane app integration.
// The framework is a peer dependency and stays external.
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    server: 'src/server/index.ts',
    provider: 'src/provider.ts',
    installer: 'src/installer.ts',
    commands: 'src/commands.ts',
  },
  format: 'esm',
  platform: 'node',
  target: 'node24',
  dts: true,
  sourcemap: true,
  clean: true,
  deps: { neverBundle: [/^@strutvane\/framework/] },
})
