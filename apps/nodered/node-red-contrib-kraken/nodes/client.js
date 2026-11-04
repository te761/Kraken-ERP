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

/** {{payload.number}}, {{record.name}}, {{heute}}, {{heute+7}} in Texten ersetzen */
function fill(template, msg) {
  return String(template || '').replace(/\{\{\s*([\w.+-]+)\s*\}\}/g, (_, key) => {
    const m = /^heute([+-]\d+)?$/.exec(key);
    if (m) return today(m[1] ? Number(m[1]) : 0);
    const v = lookup(msg, key);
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

module.exports = { call, fill, target, fail, today, registerEditorApi, KrakenError };
