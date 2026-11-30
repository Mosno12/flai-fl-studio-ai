import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
const watch = process.argv.includes('--watch');
mkdirSync('dist', { recursive: true });
const common = { bundle: true, platform: 'node', format: 'esm', target: 'node22', sourcemap: true, logLevel: 'info' };
const jobs = [
  { ...common, entryPoints: ['apps/cdp/src/index.ts'], outfile: 'apps/cdp/dist/index.js' },
  { ...common, entryPoints: ['apps/probe/src/cli.ts'], outfile: 'apps/probe/dist/cli.js' },
  { ...common, entryPoints: ['apps/agent/src/index.ts'], outfile: 'apps/agent/dist/server.js' },
  { bundle: true, platform: 'browser', format: 'iife', target: 'chrome120', entryPoints: ['inject/ui/ui.ts'], outfile: 'inject/ui/dist/ui.js', sourcemap: true, logLevel: 'info' },
];
await Promise.all(jobs.map(j => build(j)));
console.log('build ok');
