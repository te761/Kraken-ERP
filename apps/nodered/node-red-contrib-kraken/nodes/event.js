'use strict';
const { call, fail } = require('./client');

/**
 * Wartet per Long-Polling auf Ereignisse aus Kraken. Der Stand (Cursor) wird im Kontext des Bausteins gemerkt,
 * damit nach einem Neustart nichts doppelt oder verloren ist (Kontextspeicher „localfilesystem“ empfohlen).
 */
module.exports = function (RED) {
  function KrakenEvent(n) {
    RED.nodes.createNode(this, n);
    const node = this;
    node.server = RED.nodes.getNode(n.server);
    node.model = n.model;
    node.ops = ['created', 'updated', 'deleted'].filter((o) => n['op_' + o] !== false);
    node.stateTo = n.stateTo || '';
    node.field = (n.field || '').trim();
    node.withRecord = !!n.withRecord;
    let stopped = false;
    let controller = null;
    const store = n.store || undefined;

    async function loop() {
      let errors = 0;
      while (!stopped) {
        try {
          let cursor = node.context().get('cursor', store);
          if (!cursor) {
            cursor = (await call(node.server, 'GET', '/events')).cursor;
            node.context().set('cursor', cursor, store);
          }
          node.status({ fill: 'green', shape: 'dot', text: 'wartet auf Ereignisse' });
          controller = new AbortController();
          const q = new URLSearchParams({ after: cursor, wait: '25', limit: '100' });
          if (node.model) q.set('models', node.model);
          const r = await call(node.server, 'GET', '/events?' + q, null, controller.signal);
          for (const ev of r.events) {
            if (stopped) return;
            if (!node.ops.includes(ev.op)) continue;
            if (node.stateTo && ev.stateTo !== node.stateTo) continue;
            if (node.field && !(ev.op === 'created' || ev.changed.includes(node.field))) continue;
            const msg = { topic: ev.model + '.' + ev.op, payload: ev, kraken: { model: ev.model, id: ev.recordId } };
            if (node.withRecord && ev.op !== 'deleted') {
              try {
                msg.record = await call(node.server, 'GET', '/models/' + ev.model + '/' + ev.recordId);
              } catch (err) {
                msg.record = null; // inzwischen gelöscht oder keine Rechte
              }
            }
            node.send(msg);
          }
          node.context().set('cursor', r.cursor, store);
          errors = 0;
        } catch (err) {
          if (stopped) return;
          errors++;
          node.status({ fill: 'red', shape: 'ring', text: String(err.message).slice(0, 40) });
          if (errors === 1) node.warn('Kraken-Ereignisse: ' + err.message);
          // Netz weg oder Kraken startet neu: zunehmend länger warten (max. 60 s)
          await new Promise((res) => setTimeout(res, Math.min(60000, 2000 * errors)));
        }
      }
    }

    node.on('close', (done) => {
      stopped = true;
      if (controller) controller.abort();
      done();
    });
    if (!node.server) {
      fail(node, {}, null, new Error('Kein Kraken-Server gewählt'));
      return;
    }
    loop();
  }
  RED.nodes.registerType('kraken-event', KrakenEvent);
};
