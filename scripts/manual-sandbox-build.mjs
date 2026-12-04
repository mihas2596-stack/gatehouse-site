// Temporary test deployment only. Does not create a booking, session, or payment.
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'gatehouse-sandbox-'));
try {
  const output = join(dir, 'preflight.mjs');
  await build({entryPoints: ['api/_manual_sandbox.ts'], outfile: output, bundle: true, platform: 'node', format: 'esm'});
  const {ready} = await import(pathToFileURL(output).href);
  await ready();
  console.log('Sandbox isolation verified. No payment or booking was created.');
} finally {
  await rm(dir, {recursive: true, force: true});
}
