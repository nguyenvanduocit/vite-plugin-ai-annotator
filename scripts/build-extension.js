// Builds the Chrome extension into extension/dist (load it unpacked from there).
const esbuild = require('esbuild')
const path = require('path')
const fs = require('fs')

const extDir = path.join(__dirname, '..', 'extension')
const outDir = path.join(extDir, 'dist')

fs.rmSync(outDir, { recursive: true, force: true })
fs.cpSync(path.join(extDir, 'public'), outDir, { recursive: true })

esbuild.build({
  entryPoints: ['sidepanel', 'background', 'picker'].map((name) => path.join(extDir, 'src', `${name}.ts`)),
  outdir: outDir,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  tsconfig: path.join(extDir, 'tsconfig.json'),
  minify: false,
}).catch(() => process.exit(1))
