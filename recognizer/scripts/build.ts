const r = await Bun.build({
  entrypoints: ['src/page/scene.ts'],
  outdir: 'dist',
  target: 'browser',
  format: 'iife',
  minify: false,
  naming: 'page.js',
});
if (!r.success) { for (const l of r.logs) console.error(l); process.exit(1); }
console.log('built dist/page.js', (await Bun.file('dist/page.js').size) / 1024 | 0, 'KB');
