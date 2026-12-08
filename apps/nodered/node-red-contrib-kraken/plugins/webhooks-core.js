/**
 * Freigabe öffentlicher Webhooks (Issue #8) – ohne Node-RED prüfbar (apps/api/test/nodered-webhooks.test.mjs).
 *
 * Ein `http in`-Baustein öffnet einen Endpunkt unter /prozesse/hook/… ohne Anmeldung. Er antwortet erst, wenn ein Administrator
 * ihn freigegeben hat. Die Freigabe gilt für Methode, Adresse und den Ablauf dahinter (alle Bausteine, die vom Endpunkt aus
 * erreichbar sind, ohne Lage im Editor): wird davon etwas geändert, braucht es eine neue Freigabe – sonst ließe sich ein harmloser,
 * freigegebener Endpunkt nachträglich zu einem machen, der mit dem Dienstzugang Daten ändert.
 *
 * Gespeichert in <userDir>/kraken-webhooks.json. Fehlt die Datei beim ersten Start mit dieser Version, gelten alle schon
 * vorhandenen Webhooks als freigegeben (sonst fielen sie beim Update still aus) – das steht im Protokoll.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Recht in Node-RED, das nur Administratoren haben (siehe apps/nodered/auth.js) */
const APPROVE = 'kraken.webhooks.approve';
const FILE = 'kraken-webhooks.json';

/** Eigenschaften, die nur die Darstellung im Editor betreffen */
const LAYOUT = new Set(['x', 'y', 'w', 'h', 'g', 'l', 'info', 'inputLabels', 'outputLabels', 'icon', 'color']);

function stable(v, top) {
  if (Array.isArray(v)) return v.map((x) => stable(x, false));
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) if (!(top && LAYOUT.has(k)) && k !== 'credentials') out[k] = stable(v[k], false);
    return out;
  }
  return v;
}

const normUrl = (u) => {
  const s = String(u || '');
  return s.startsWith('/') ? s : '/' + s;
};

/** alle Bausteine, die von `id` aus erreichbar sind (Verbindungen, Link-Bausteine, Teilabläufe) – sortiert nach id */
function reachable(byId, id) {
  const seen = new Set();
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift();
    if (seen.has(cur) || !byId.has(cur)) continue;
    seen.add(cur);
    const n = byId.get(cur);
    for (const port of n.wires || []) for (const t of port || []) queue.push(t);
    if ((n.type === 'link out' || n.type === 'link call') && Array.isArray(n.links)) queue.push(...n.links);
    const sub = /^subflow:(.+)$/.exec(n.type || '');
    if (sub) {
      queue.push(sub[1]);
      for (const m of byId.values()) if (m.z === sub[1]) queue.push(m.id);
    }
  }
  return [...seen].sort().map((x) => byId.get(x));
}

function fingerprint(byId, id) {
  const nodes = reachable(byId, id).map((n) => stable(n, true));
  return crypto.createHash('sha256').update(JSON.stringify(nodes)).digest('hex').slice(0, 24);
}

/** Webhooks und Abläufe aus der (flachen) Ablaufliste */
function scan(flows) {
  const list = Array.isArray(flows) ? flows.filter((n) => n && n.id) : [];
  const byId = new Map(list.map((n) => [n.id, n]));
  const containers = new Map(list.filter((n) => n.type === 'tab' || n.type === 'subflow').map((n) => [n.id, n]));
  const hooks = list
    .filter((n) => n.type === 'http in')
    .map((n) => {
      const c = containers.get(n.z);
      return {
        id: n.id,
        name: n.name || '',
        method: String(n.method || 'get').toLowerCase(),
        url: normUrl(n.url),
        flow: c ? c.label || c.name || c.id : n.z || '',
        flowId: n.z || null,
        disabled: !!n.d || !!(c && c.disabled),
        fingerprint: fingerprint(byId, n.id),
      };
    });
  const tabs = list
    .filter((n) => n.type === 'tab')
    .map((t) => ({
      id: t.id,
      label: t.label || t.id,
      disabled: !!t.disabled,
      nodes: list.filter((n) => n.z === t.id).length,
      webhooks: hooks.filter((h) => h.flowId === t.id).length,
    }));
  return { hooks, tabs };
}

/** 'approved' | 'changed' (freigegeben, seitdem geändert) | 'pending' (nie freigegeben) */
function stateOf(hook, approval) {
  if (!approval) return 'pending';
  return approval.method === hook.method && approval.url === hook.url && approval.fingerprint === hook.fingerprint ? 'approved' : 'changed';
}

function createGuard({ dir, now = () => new Date(), log = console } = {}) {
  const file = path.join(dir, FILE);
  let store = null; // { approved: { id: { method, url, fingerprint, by, at } }, lastChange }
  let current = { hooks: [], tabs: [] };
  let started = false;

  function load() {
    if (store) return store;
    try {
      store = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!store || typeof store !== 'object' || typeof store.approved !== 'object' || !store.approved) store = { approved: {} };
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn(`[Kraken] ${FILE} nicht lesbar (${err.message}) – alle Webhooks gelten als nicht freigegeben`);
      store = err.code === 'ENOENT' ? null : { approved: {} };
    }
    return store;
  }
  function save() {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    fs.renameSync(tmp, file);
  }

  /** nach jedem (Neu-)Start der Abläufe; gibt die Webhooks zurück, die auf eine Freigabe warten */
  function onFlows(flows) {
    current = scan(flows);
    const firstRun = !started && load() === null;
    started = true;
    if (firstRun) {
      store = { approved: {}, lastChange: null };
      for (const h of current.hooks) store.approved[h.id] = { method: h.method, url: h.url, fingerprint: h.fingerprint, by: 'bestehend beim Update', at: now().toISOString() };
      if (current.hooks.length) log.warn(`[Kraken] Webhooks brauchen jetzt eine Freigabe durch Administratoren; die ${current.hooks.length} vorhandenen gelten als freigegeben (${current.hooks.map((h) => h.method.toUpperCase() + ' ' + h.url).join(', ')})`);
      save();
    }
    const waiting = list().webhooks.filter((h) => h.state !== 'approved' && !h.disabled);
    if (waiting.length) log.warn(`[Kraken] Webhooks warten auf Freigabe (Prozess-Editor → Seitenleiste „Freigaben“): ${waiting.map((h) => h.method.toUpperCase() + ' ' + h.url).join(', ')}`);
    return waiting;
  }

  /** Antwortet der Endpunkt? (id = Baustein im gespeicherten Ablauf; in Teilabläufen die Vorlage) */
  function allowed(id) {
    const h = current.hooks.find((x) => x.id === id);
    const s = load();
    return !!h && !!s && stateOf(h, s.approved[id]) === 'approved';
  }

  function list() {
    const s = load() || { approved: {} };
    return {
      webhooks: current.hooks.map((h) => {
        const a = s.approved[h.id];
        const { fingerprint: _f, ...rest } = h;
        return { ...rest, state: stateOf(h, a), approvedBy: a ? a.by : null, approvedAt: a ? a.at : null };
      }),
      flows: current.tabs,
      lastChange: s.lastChange || null,
    };
  }

  function approve(id, by) {
    const h = current.hooks.find((x) => x.id === id);
    if (!h) return false;
    if (!load()) store = { approved: {} };
    store.approved[id] = { method: h.method, url: h.url, fingerprint: h.fingerprint, by: by || '?', at: now().toISOString() };
    save();
    return true;
  }

  function revoke(id) {
    if (!load() || !store.approved[id]) return false;
    delete store.approved[id];
    save();
    return true;
  }

  /** Übernahme im Editor (Audit-Ereignis flows.set): wer und wann */
  function recordChange(by) {
    if (!load()) store = { approved: {} };
    store.lastChange = { by: by || '?', at: now().toISOString() };
    save();
  }

  return { onFlows, allowed, list, approve, revoke, recordChange, file };
}

module.exports = { APPROVE, FILE, scan, stateOf, fingerprint, createGuard };
