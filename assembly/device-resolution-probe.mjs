// Device-side probe: dump the runtime resolution the launcher would compute.
// Usage (on device, via run-as + the app's node binary):
//   libnode_dsh.so --expose-internals /data/data/dev.dsh.spike/files/probe.mjs
import { createRuntimeResolution } from '/data/data/dev.dsh.spike/files/runtime/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'

const anchor = '/data/data/dev.dsh.spike/files/runtime/package.json'
const r = await createRuntimeResolution({ installAnchor: anchor })
const ext = [...r.entries].filter(e => e.name.startsWith('@dsh-external'))
console.log('entries total:', [...r.entries].length)
console.log('profilesDir:', r.profilesDir)
console.log('profileDir:', r.profileDir ?? '(none)')
console.log('@dsh-external entries:')
for (const e of ext) console.log('  ', e.name, '->', e.packageDir, '(scope:', e.scope + ', declarer:', e.declarer + ')')
