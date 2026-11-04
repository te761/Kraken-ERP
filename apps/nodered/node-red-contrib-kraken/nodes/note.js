'use strict';
const { call, fill, target, fail } = require('./client');

/** Notiz in den Verlauf eines Datensatzes schreiben – Text mit Platzhaltern oder aus msg.payload */
module.exports = function (RED) {
  function KrakenNote(n) {
    RED.nodes.createNode(this, n);
    const node = this;
    node.server = RED.nodes.getNode(n.server);
    node.model = n.model;
    node.recordId = n.recordId;
    node.text = n.text;
    node.on('input', async (msg, send, done) => {
      try {
        const { model, id } = target(node, msg);
        if (!id) throw new Error('Keine Datensatz-Nummer: im Baustein angeben oder msg.kraken.id setzen');
        const text = node.text ? fill(node.text, msg) : typeof msg.payload === 'string' ? msg.payload : '';
        if (!text.trim()) throw new Error('Kein Text: im Baustein eintragen oder als msg.payload übergeben');
        await call(node.server, 'POST', '/models/' + model + '/' + id + '/notes', { text });
        node.status({ fill: 'green', shape: 'dot', text: 'Notiz an #' + id });
        send(msg);
        done();
      } catch (err) {
        fail(node, msg, done, err);
      }
    });
  }
  RED.nodes.registerType('kraken-note', KrakenNote);
};
