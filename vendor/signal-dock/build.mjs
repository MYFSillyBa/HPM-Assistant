import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const vendor = fileURLToPath(new URL('.', import.meta.url));
const extension = path.resolve(vendor, '../..');
const output = path.join(vendor, 'dist');

await mkdir(output, { recursive: true });
await build({
    absWorkingDir: extension,
    entryPoints: { app: 'vendor/signal-dock/web/app.mjs' },
    outdir: output,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome114',
    minify: true,
    legalComments: 'linked',
});
await Promise.all([
    copyFile(path.join(vendor, 'web', 'index.html'), path.join(output, 'index.html')),
    copyFile(path.join(extension, 'node_modules', 'three', 'LICENSE'), path.join(output, 'THREE-LICENSE.txt')),
    copyFile(path.join(extension, 'node_modules', 'html-to-image', 'LICENSE'), path.join(output, 'HTML-TO-IMAGE-LICENSE.txt')),
]);
