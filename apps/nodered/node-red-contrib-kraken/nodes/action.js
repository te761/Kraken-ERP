'use strict';
const { call, target, fail } = require('./client');

/** Knopf-Aktion am Datensatz ausführen (z. B. „Erledigt“, „Zur Prüfung geben“); Eingaben aus msg.payload */
module.exports = function (RED) {
  function KrakenAction(n) {
    RED.nodes.createNode(this, n);
    const node = this;
    node.server = RED.nodes.getNode(n.server);
    node.model = n.model;
    node.action = n.action;
    node.recordId = n.recordId;
    node.on('input', async (msg, send, done) => {
      try {
        const { model, id } = target(node, msg);
        const action = node.action || msg.action;
        if (!id) throw new Error('Keine Datensatz-Nummer: im Baustein angeben oder msg.kraken.id setzen');
        if (!action) throw new Error('Keine Aktion gewählt');
        const input = msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload) ? msg.payload : {};
        const r = await call(node.server, 'POST', '/models/' + model + '/' + id + '/actions/' + action, input);
        msg.payload = r.record ?? r;
        msg.message = r.message;
        msg.kraken = r.open ? { model: r.open.model, id: r.open.id } : { model, id };
        node.status({ fill: 'green', shape: 'dot', text: String(r.message || 'ausgeführt').slice(0, 40) });
        send(msg);
        done();
      } catch (err) {
        fail(node, msg, done, err);
      }
    });
  }
  RED.nodes.registerType('kraken-action', KrakenAction);
};
