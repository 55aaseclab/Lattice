import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const destination = process.argv[2] ?? process.env.BITOS_WEB_APPS_DIR;
if (!destination) throw new Error('Set BITOS_WEB_APPS_DIR or pass an installation directory');

const root = resolve(destination);
const manifest = JSON.parse(await readFile(new URL('./web/manifest.json', import.meta.url), 'utf8'));
const build = new URL('./dist-bitos-app/', import.meta.url);
const registry = join(root, 'registry.json');

async function registryEntries() {
  try {
    const data = JSON.parse(await readFile(registry, 'utf8'));
    if (!Array.isArray(data.apps)) throw new Error('Invalid BitOS app registry');
    return data.apps.filter(app => app.id !== manifest.id);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

async function equalFiles(left, right) {
  const entries = await readdir(left, { withFileTypes: true });
  if (entries.length !== (await readdir(right)).length) return false;
  for (const file of entries) {
    if (!file.isFile() || !(await readFile(join(left, file.name))).equals(await readFile(join(right, file.name)))) return false;
  }
  return true;
}

await mkdir(root, { recursive: true });
const lock = join(root, '.publish-lock');
await mkdir(lock);
try {
  const apps = await registryEntries();
  const stage = await mkdtemp(join(lock, 'release-'));
  const prepared = join(stage, manifest.version);
  const versions = join(root, manifest.id);
  const version = join(versions, manifest.version);
  await cp(build, prepared, { recursive: true });
  await mkdir(versions, { recursive: true });
  try {
    await rename(prepared, version);
  } catch (error) {
    if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
    if (!await equalFiles(prepared, version)) throw new Error('This version already has different published files');
  }
  apps.push({ ...manifest, entry: `/apps/web/${manifest.id}/${manifest.version}/index.html` });
  const pending = join(stage, 'registry.json');
  await writeFile(pending, JSON.stringify({ apps }, null, 2) + '\n');
  await rename(pending, registry);
  console.log(registry);
} finally {
  await rm(lock, { recursive: true, force: true });
}
