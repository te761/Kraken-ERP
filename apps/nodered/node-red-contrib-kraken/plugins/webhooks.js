/**
 * Plugin „Freigaben“: öffentliche Webhooks (`http in`) antworten erst nach Freigabe durch Administratoren; Übersicht aller
 * Abläufe, Webhooks und der letzten Änderung in der Seitenleiste des Editors (webhooks.html). Logik: webhooks-core.js.
 */
'use strict';

const { EventEmitter } = require('node:events');
const { APPROVE, createGuard } = require('./webhooks-core');

const AUDIT = 98; // Protokollstufe „audit“ in Node-RED

module.exports = function (RED) {
  const guard = createGuard({ dir: RED.settings.userDir || process.cwd(), log: RED.log });

  RED.events.on('flows:started', (e) => {
    try {
      // e.config = { flows: [alle Bausteine, flach], rev }
      const all = e && e.config && Array.isArray(e.config.flows) ? e.config.flows : [];
      const waiting = guard.onFlows(all);
      if (waiting.length) RED.comms.publish('kraken/webhooks', { waiting: waiting.map((h) => h.method.toUpperCase() + ' ' + h.url) }, false);
    } catch (err) {
      RED.log.error('[Kraken] Freigaben der Webhooks: ' + err.message);
    }
  });

  // wer hat zuletzt übernommen (Audit-Ereignis „flows.set“ beim Übernehmen im Editor)
  const audit = new EventEmitter();
  audit.on('log', (msg) => {
    if (msg && msg.level === AUDIT && msg.event === 'flows.set') {
      try {
        guard.recordChange(msg.user && msg.user.username);
      } catch (err) {
        RED.log.warn('[Kraken] Letzte Änderung nicht gespeichert: ' + err.message);
      }
    }
  });
  RED.log.addHandler(audit);

  // Anfragen an nicht freigegebene Webhooks: 403, der Ablauf läuft nicht los
  RED.hooks.add('onSend.kraken-webhooks', (events) => {
    for (const e of events) {
      const node = e && e.source && e.source.node;
      if (!node || node.type !== 'http in') continue;
      if (guard.allowed(node._alias || node.id)) continue;
      const res = e.msg && e.msg.res && e.msg.res._res;
      if (res && !res.headersSent) {
        res.status(403).type('text/plain; charset=utf-8').send('Dieser Webhook ist noch nicht freigegeben (Prozess-Editor → Seitenleiste „Freigaben“, nur Administratoren).');
      }
      return false;
    }
  });

  RED.httpAdmin.get('/kraken/webhooks', RED.auth.needsPermission('flows.read'), (req, res) => res.json(guard.list()));
  RED.httpAdmin.post('/kraken/webhooks/:id/approve', RED.auth.needsPermission(APPROVE), (req, res) => {
    if (!guard.approve(req.params.id, req.user && req.user.username)) return res.status(404).json({ message: 'Webhook nicht gefunden – erst übernehmen, dann freigeben' });
    RED.log.audit({ event: 'kraken.webhooks.approve', id: req.params.id }, req);
    res.json(guard.list());
  });
  RED.httpAdmin.post('/kraken/webhooks/:id/revoke', RED.auth.needsPermission(APPROVE), (req, res) => {
    guard.revoke(req.params.id);
    RED.log.audit({ event: 'kraken.webhooks.revoke', id: req.params.id }, req);
    res.json(guard.list());
  });

  RED.plugins.registerPlugin('kraken-webhooks', { type: 'kraken-webhooks' });
};
