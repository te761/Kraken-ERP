// Startet die API für die Browser-Tests: leert die Testdatenbank, lädt die Demodaten und startet den Server.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const api = path.join(import.meta.dirname, '..', '..', 'api');
const pg = createRequire(path.join(api, 'package.json'))('pg');

const url = process.env.DATABASE_URL ?? '';
const name = new URL(url).pathname.slice(1);
// Die Datenbank wird geleert – nur eine, die erkennbar für diese Tests da ist
if (!/e2e/.test(name)) {
  console.error(`Die Datenbank „${name}“ wird nicht angefasst: Der Name muss „e2e“ enthalten (E2E_DATABASE_URL).`);
  process.exit(2);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS drizzle CASCADE;');
await client.end();

const demo = spawnSync(process.execPath, [path.join(api, 'dist', 'demo', 'cli.js'), '--strict'], { cwd: api, stdio: 'inherit' });
if (demo.status !== 0) process.exit(demo.status ?? 1);

const server = spawn(process.execPath, [path.join(api, 'dist', 'main.js')], { cwd: api, stdio: 'inherit' });
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => server.kill(s));
server.on('exit', (code) => process.exit(code ?? 0));
