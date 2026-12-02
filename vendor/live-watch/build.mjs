import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const vendor = fileURLToPath(new URL('.', import.meta.url));
const output = path.join(vendor, 'dist');

await mkdir(output, { recursive: true });
await build({
    absWorkingDir: vendor,
    entryPoints: ['src/controller.ts'],
    outfile: 'dist/controller.cjs',
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    external: ['vscode'],
});
