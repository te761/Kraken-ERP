'use strict';
const { call, fill, target, fail, readableRecord } = require('./client');

/** Datensatz lesen (Nummer aus der Nachricht) oder suchen (Filter wie in der Kraken-Liste) */
module.exports = function (RED) {
  function KrakenGet(n) {
    RED.nodes.createNode(this, n);
    const node = this;
    node.server = RED.nodes.getNode(n.server);
    node.model = n.model;
    node.mode = n.mode || 'one';
    node.recordId = n.recordId;
    node.filter = n.filter || '';
    node.limit = Number(n.limit) || 100;
    node.split = !!n.split;
    node.groupBy = (n.groupBy || '').trim();
    node.readable = !!n.readable;

    node.on('input', async (msg, send, done) => {
      try {
        node.status({ fill: 'blue', shape: 'dot', text: 'liest …' });
        if (node.mode === 'one') {
          const { model, id } = target(node, msg);
          if (!id) throw new Error('Keine Datensatz-Nummer: im Baustein angeben oder msg.kraken.id setzen');
          msg.payload = await call(node.server, 'GET', '/models/' + model + '/' + id);
          if (node.readable) msg.payload = readableRecord(msg.payload);
          msg.kraken = { model, id };
          node.status({});
          send(msg);
        } else {
          const model = node.model || (msg.kraken && msg.kraken.model);
          if (!model) throw new Error('Kein Bereich gewählt');
          const q = new URLSearchParams(fill(node.filter, msg).replace(/^\?/, ''));
          q.set('limit', String(node.limit));
          const r = await call(node.server, 'GET', '/models/' + model + '?' + q);
          // gruppiert wird nach dem Rohwert, angezeigt lesbar
          const show = (item) => (node.readable ? readableRecord(item) : item);
          node.status({ fill: 'grey', shape: 'dot', text: r.total + ' gefunden' });
          if (node.groupBy) {
            // je Wert eines Feldes eine Nachricht, z. B. je Mitarbeiter seine Einsätze
            const groups = new Map();
            for (const item of r.items) {
              const value = item[node.groupBy] ?? null;
              const key = JSON.stringify(value);
              if (!groups.has(key)) groups.set(key, { value, label: (item._display && item._display[node.groupBy]) ?? (value === null ? '' : String(value)), items: [] });
              groups.get(key).items.push(show(item));
            }
            for (const g of groups.values()) {
              send({ ...RED.util.cloneMessage(msg), payload: g.items, group: { value: g.value, label: g.label }, kraken: { model }, total: g.items.length });
            }
          } else if (node.split) {
            for (const item of r.items) send({ ...RED.util.cloneMessage(msg), payload: show(item), kraken: { model, id: item.id }, total: r.total });
          } else {
            msg.payload = r.items.map(show);
            msg.total = r.total;
            send(msg);
          }
        }
        done();
      } catch (err) {
        fail(node, msg, done, err);
      }
    });
  }
  RED.nodes.registerType('kraken-get', KrakenGet);
};
