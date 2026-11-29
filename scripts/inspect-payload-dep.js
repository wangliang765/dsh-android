// Inspect how the payload resolves a dependency from a given importer path.
// Usage: node scripts/inspect-payload-dep.js <importer-rel> <dep-name>
//   importer-rel: payload-relative path of the importing package dir
//   dep-name:     the bare specifier to resolve
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const payload = join(process.cwd(), 'assembly', 'payload', 'dsh');
const importerRel = process.argv[2];
const dep = process.argv[3];
const importer = join(payload, importerRel);

const req = createRequire(pathToFileURL(join(importer, 'package.json')));
try {
  const resolved = req.resolve(dep);
  const version = req(join(dep, 'package.json')).version;
  console.log(`${dep} from ${importerRel}:`);
  console.log('  resolved:', resolved);
  console.log('  version:', version);
} catch (error) {
  console.log(`${dep} from ${importerRel}: FAILED — ${error.code ?? error.message}`);
}
