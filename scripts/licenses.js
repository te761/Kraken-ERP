// Lizenzen aller Produktions-Abhängigkeiten (direkt + indirekt) einer App ermitteln.
// Aufruf aus dem Projektordner: node scripts/licenses.js apps/api   bzw.   node scripts/licenses.js apps/web
const fs = require('fs'), path = require('path');
const app = process.argv[2];
const root = path.resolve(app);
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
const seen = new Map();
function resolve(name, from) {
  let dir = from;
  while (true) {
    const p = path.join(dir, 'node_modules', name, 'package.json');
    if (fs.existsSync(p)) return p;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}
function walk(name, from) {
  const p = resolve(name, from);
  if (!p || seen.has(p)) return;
  const j = JSON.parse(fs.readFileSync(p));
  const lic = typeof j.license === 'string' ? j.license : j.license?.type ?? (j.licenses ? j.licenses.map((l) => l.type ?? l).join(' OR ') : 'UNBEKANNT');
  seen.set(p, { name: j.name, version: j.version, lic });
  for (const d of Object.keys({ ...(j.dependencies || {}), ...(j.optionalDependencies || {}) })) walk(d, path.dirname(p));
}
for (const d of Object.keys(pkg.dependencies)) walk(d, root);
const direct = Object.keys(pkg.dependencies).map((d) => [...seen.values()].find((v) => v.name === d));
const summary = {};
for (const v of seen.values()) summary[v.lic] = (summary[v.lic] || 0) + 1;
console.log(JSON.stringify({ app, total: seen.size, summary, direct, nonPermissive: [...seen.values()].filter((v) => !/^(MIT|MIT-0|ISC|Apache-2\.0|BSD-2-Clause|BSD-3-Clause|0BSD|BlueOak-1\.0\.0|OFL-1\.1|CC0-1\.0|Unlicense|Python-2\.0|\(MIT OR Apache-2\.0\)|\(Apache-2\.0 OR MIT\)|\(MIT OR CC0-1\.0\)|MIT OR Apache-2\.0)$/.test(v.lic)) }, null, 1));
