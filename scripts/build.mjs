import { readdirSync } from 'node:fs';
import * as esbuild from 'esbuild';

const has = (flag) => process.argv.includes(flag);
const common = { bundle: true, logLevel: 'info', minify: has('--production'), sourcemap: has('--production') ? false : 'linked' };
const node = { ...common, platform: 'node', format: 'cjs', target: 'node20' };

const targets = has('--tests')
  ? [{ ...node, entryPoints: readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`), outdir: 'dist/test' }]
  : [
      { ...node, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'] },
      { ...common, entryPoints: { webview: 'src/webview/main.tsx', launcher: 'src/webview/launcher.tsx' }, outdir: 'media', format: 'iife', target: 'es2022', jsx: 'automatic', jsxImportSource: 'preact' },
    ];

if (has('--watch')) for (const t of targets) await (await esbuild.context(t)).watch();
else await Promise.all(targets.map((t) => esbuild.build(t)));
