import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const stub = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'stub-cf.mjs')).href;
registerHooks({ resolve(spec, ctx, next) { return spec === 'cloudflare:workers' ? { url: stub, shortCircuit: true } : next(spec, ctx); } });
