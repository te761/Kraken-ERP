'use strict';
const { call, target, fail } = require('./client');

/** Datensatz ändern oder anlegen; Werte aus msg.payload (Objekt mit Feldnamen wie in Kraken) */
module.exports = function (RED) {
  function KrakenWrite(n) {
    RED.nodes.createNode(this, n);
    const node = this;
    node.server = RED.nodes.getNode(n.server);
    node.model = n.model;
    node.mode = n.mode || 'update';
    node.recordId = n.recordId;
    node.on('input', async (msg, send, done) => {
      try {
        const values = msg.payload;
        if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('msg.payload muss ein Objekt mit Feldern sein, z. B. { "priority": "1" }');
        const { model, id } = target(node, msg);
        let rec;
        if (node.mode === 'create') rec = await call(node.server, 'POST', '/models/' + model, values);
        else {
          if (!id) throw new Error('Keine Datensatz-Nummer: im Baustein angeben oder msg.kraken.id setzen');
          rec = await call(node.server, 'PATCH', '/models/' + model + '/' + id, values);
        }
        msg.payload = rec;
        msg.kraken = { model, id: rec.id };
        node.status({ fill: 'green', shape: 'dot', text: node.mode === 'create' ? 'angelegt #' + rec.id : 'gespeichert #' + rec.id });
        send(msg);
        done();
      } catch (err) {
        fail(node, msg, done, err);
      }
    });
  }
  RED.nodes.registerType('kraken-write', KrakenWrite);
};
