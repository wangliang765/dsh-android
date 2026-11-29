// Device-side probe: decompress the old session's first record and print its
// format version without opening/migrating the session.
import { readFileSync } from 'node:fs'

const path = process.argv[2]
const { zstdDecompressSync } = await import('node:zlib')
const buf = readFileSync(path)
const out = zstdDecompressSync(buf)
const first = out.toString('utf8').split('\n')[0]
const rec = JSON.parse(first)
console.log(JSON.stringify(rec).slice(0, 500))
console.log('format:', JSON.stringify(rec.format ?? rec.generation?.format ?? null))
console.log('session name:', rec.name ?? rec.session?.name ?? null)
