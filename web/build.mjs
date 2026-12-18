import { copyFile, mkdir, rm } from 'node:fs/promises';

const source = new URL('./src/', import.meta.url);
const output = new URL('../dist-bitos-app/', import.meta.url);
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await Promise.all(['index.html', 'app.mjs', 'styles.css'].map(file => copyFile(new URL(file, source), new URL(file, output))));
