// Writes manifest.json for a folder of takes that is put on a web server (see src/core/remote.ts):
//   node tools/make_manifest.mjs <folder> ["title"]
// Every folder below <folder> that holds a TRACIN take (slots.idx) or an EGO take (video*.mp4) is listed with
// its files and their sizes. The viewer reads this list first and then only the parts of the files it needs.
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const [root, title] = process.argv.slice(2);
if (!root) { console.error('usage: node tools/make_manifest.mjs <folder> ["title"]'); process.exit(1); }

const folders = {};
let bytes = 0;
const walk = (dir) => {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const files = entries.filter((e) => e.isFile() && !e.name.startsWith('.'));
  const isTake = files.some((f) => f.name === 'slots.idx') || files.some((f) => /^video(_live_\d+)?\.mp4$/i.test(f.name));
  if (isTake) {
    folders[relative(root, dir).split('\\').join('/')] = files.map((f) => { const size = statSync(join(dir, f.name)).size; bytes += size; return { name: f.name, size }; });
    return;
  }
  for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) walk(join(dir, e.name));
};
walk(root);

const manifest = { schema: 'movin.sample_manifest/1', ...(title ? { title } : {}), folders };
writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
console.log(`${Object.keys(folders).length} take folders, ${(bytes / 2 ** 30).toFixed(2)} GiB -> ${join(root, 'manifest.json')}`);
