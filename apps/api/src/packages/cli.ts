/**
 * Vorlagenpakete auf der Kommandozeile:
 *   node dist/packages/cli.js list
 *   node dist/packages/cli.js install <paket> [weitere …]
 * Braucht DATABASE_URL; führt vorher die Migrationen aus.
 */
import 'reflect-metadata';
import { pool, runMigrations } from '../db/client';
import { errLine } from '../core/logsafe';
import { seed } from '../db/seed';
import { registerAllModels } from '../models';
import { loadCustomFields } from '../core/customFields';
import { installPackage, listPackages } from './packages';

async function main() {
  const [cmd, ...codes] = process.argv.slice(2);
  registerAllModels();
  await runMigrations();
  await seed();
  await loadCustomFields();
  if (cmd === 'list' || !cmd) {
    for (const p of await listPackages()) console.log(`${p.installed ? '✓' : ' '} ${p.code.padEnd(24)} ${p.name}`);
  } else if (cmd === 'install') {
    if (!codes.length) throw new Error('Welches Paket? Liste mit: list');
    for (const c of codes) {
      const r = await installPackage(c, null);
      console.log(`${c}: installiert (${r.installed.join(', ')}) – angelegt: ${JSON.stringify(r.created)}`);
    }
  } else {
    throw new Error(`Unbekannter Befehl „${cmd}“ (list, install)`);
  }
  await pool.end();
}

main().catch(async (e) => {
  console.error(errLine(e));
  await pool.end().catch(() => undefined);
  process.exit(1);
});
