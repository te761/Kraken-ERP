/**
 * Gemeinsame Hilfen der Kraken-Bausteine: Aufrufe an die Kraken-API mit dem API-Schlüssel des Konfigurationsknotens,
 * Platzhalter in Texten ({{feld}}, {{heute}}) und das Ermitteln von Modell und Datensatz aus der Nachricht.
 */
'use strict';

class KrakenError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function call(server, method, path, body, signal) {
  if (!server) throw new KrakenError('Kein Kraken-Server gewählt');
  const key = server.credentials && server.credentials.apiKey;
  if (!key) throw new KrakenError('Im Kraken-Server fehlt der API-Schlüssel');
  const res = await fetch(server.url.replace(/\/+$/, '') + '/api' + path, {
    method,
    headers: { authorization: 'Bearer ' + key, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    const fields = data && data.fields ? ' (' + Object.entries(data.fields).map(([k, v]) => k + ': ' + v).join(', ') + ')' : '';
    throw new KrakenError((data && data.message ? data.message : 'HTTP ' + res.status) + fields, res.status);
  }
  return data;
}

/** Datum in deutscher Zeit, z. B. für Filter „fällig vor heute“ */
function today(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
}

function lookup(obj, path) {
  return path.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
}

const BERLIN = 'Europe/Berlin';
const WD = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

/** Datum/Zeit lesbar: 2026-11-16 → 16.11.2026, 2026-11-16T06:00:00Z → Mo 16.11.2026 07:00 */
function readable(v) {
  if (typeof v !== 'string') return v;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v.split('-').reverse().join('.');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) {
    const d = new Date(v);
    if (isNaN(d.getTime())) return v;
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('de-DE', { timeZone: BERLIN, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false })
        .formatToParts(d)
        .map((p) => [p.type, p.value]),
    );
    const wd = WD[new Date(d.toLocaleString('en-US', { timeZone: BERLIN })).getDay()];
    return `${wd} ${parts.day}.${parts.month}.${parts.year} ${parts.hour}:${parts.minute}`;
  }
  return v;
}

/** Datums- und Zeitfelder eines Datensatzes lesbar machen (für Texte und Listen) */
function readableRecord(r) {
  if (!r || typeof r !== 'object') return r;
  const out = Array.isArray(r) ? [] : {};
  for (const [k, v] of Object.entries(r)) out[k] = typeof v === 'string' ? readable(v) : v && typeof v === 'object' && k !== '_display' ? readableRecord(v) : v;
  return out;
}

const FORMAT = {
  datum: (v) => readable(typeof v === 'string' ? v : ''),
  betrag: (v) => (v === '' || v === null || v === undefined || isNaN(Number(v)) ? String(v ?? '') : new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(Number(v))),
};

/** {{payload.number}}, {{record.name}}, {{heute}}, {{heute+7}}, {{record.expectedDate|datum}}, {{record.amountTotal|betrag}} */
function fill(template, msg) {
  return String(template || '').replace(/\{\{\s*([\w.+-]+)\s*(?:\|\s*(\w+)\s*)?\}\}/g, (_, key, fmt) => {
    const m = /^heute([+-]\d+)?$/.exec(key);
    let v = m ? today(m[1] ? Number(m[1]) : 0) : lookup(msg, key);
    if (fmt && FORMAT[fmt]) return FORMAT[fmt](v);
    return v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

/** Modell und Datensatz: Einstellung im Baustein, sonst aus msg.kraken (vom Ereignis- oder Lese-Baustein) */
function target(node, msg) {
  const model = node.model || (msg.kraken && msg.kraken.model);
  const raw = node.recordId ? fill(node.recordId, msg) : msg.kraken && msg.kraken.id;
  const id = raw === undefined || raw === '' ? null : Number(raw);
  if (!model) throw new KrakenError('Kein Modell: im Baustein wählen oder msg.kraken.model setzen');
  return { model, id: Number.isInteger(id) ? id : null };
}

function fail(node, msg, done, err) {
  node.status({ fill: 'red', shape: 'ring', text: String(err.message).slice(0, 40) });
  msg.error = { message: err.message, status: err.status };
  if (done) done(err);
  else node.error(err, msg);
}

/** Admin-Endpunkt für den Editor: Modelle, Status und Aktionen des gewählten Servers (Auswahllisten) */
function registerEditorApi(RED) {
  if (registerEditorApi.done) return;
  registerEditorApi.done = true;
  RED.httpAdmin.get('/kraken/:id/models', RED.auth.needsPermission('flows.read'), async (req, res) => {
    const server = RED.nodes.getNode(req.params.id);
    try {
      res.json(await call(server, 'GET', '/events/models'));
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  });
}

module.exports = { call, fill, target, fail, today, readable, readableRecord, registerEditorApi, KrakenError };
