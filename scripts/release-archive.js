// Builds the release archive of this service from a git tag v<version>:
// dist/<id>-<version>.tar.gz with the files tracked by git (minus the ones marked export-ignore in
// .gitattributes) under a top folder <id>/, its .sha256 file and the entry for a launcher catalog.
// Usage: node scripts/release-archive.js v<version>
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

const tag = process.argv[2] ?? '';
const manifest = JSON.parse(fs.readFileSync('crealika-service.json', 'utf8'));
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (tag !== `v${manifest.version}` || pkg.version !== manifest.version) {
  console.error(`Tag ${tag || '(none)'}, crealika-service.json ${manifest.version} and package.json ${pkg.version} must match as v<version>`);
  process.exit(1);
}

const name = `${manifest.id}-${manifest.version}.tar.gz`;
fs.mkdirSync('dist', { recursive: true });
execFileSync('git', ['archive', '--format=tar.gz', `--prefix=${manifest.id}/`, '-o', `dist/${name}`, tag]);
const sha256 = createHash('sha256').update(fs.readFileSync(`dist/${name}`)).digest('hex');
fs.writeFileSync(`dist/${name}.sha256`, `${sha256}  ${name}\n`);

const repository = process.env.GITHUB_REPOSITORY ?? 'CrealikaCom/desktop-' + manifest.id;
const entry = {
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  version: manifest.version,
  source: {
    type: 'archive',
    url: `https://github.com/${repository}/releases/download/${tag}/${name}`,
    sha256,
  },
};
fs.writeFileSync('dist/catalog-entry.json', `${JSON.stringify(entry, null, 2)}\n`);
console.log(JSON.stringify(entry, null, 2));
