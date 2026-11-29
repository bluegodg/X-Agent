import { mkdir, writeFile } from 'node:fs/promises';
import { readWorkbenchAsset, workbenchBrandImages } from '../src/runtime/workbench/assets.js';

const destination = new URL('../dist/src/runtime/workbench/browser/', import.meta.url);
const files = ['app.js', 'app.css', ...workbenchBrandImages] as const;
await mkdir(destination, { recursive: true });
await Promise.all(files.map(async (file) => {
  const contents = await readWorkbenchAsset(file);
  await writeFile(new URL(file, destination), contents);
}));
