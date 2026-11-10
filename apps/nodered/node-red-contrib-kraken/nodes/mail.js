'use strict';
const { call, fill, target, fail } = require('./client');

/**
 * E-Mail zu einem Datensatz über den Postausgang von Kraken – an den Kontakt des Datensatzes (Kunde, Lieferant)
 * und/oder feste Adressen, auf Wunsch mit dem PDF des Datensatzes (Bestellung, Rechnung, Protokoll …).
 * Kein eigener Mailserver im Ablauf nötig; der Versand steht im Verlauf des Datensatzes.
 */
module.exports = function (RED) {
  function KrakenMail(n) {
    RED.nodes.createNode(this, n);
    const node = this;
    node.server = RED.nodes.getNode(n.server);
    node.model = n.model;
    node.recordId = n.recordId;
    node.to = n.to;
    node.toContact = !!n.toContact;
    node.subject = n.subject;
    node.text = n.text;
    node.attachPdf = !!n.attachPdf;
    node.on('input', async (msg, send, done) => {
      try {
        const { model, id } = target(node, msg);
        if (!id) throw new Error('Keine Datensatz-Nummer: im Baustein angeben oder msg.kraken.id setzen');
        const subject = fill(node.subject, msg).trim() || (typeof msg.topic === 'string' ? msg.topic : '');
        const message = node.text ? fill(node.text, msg) : typeof msg.payload === 'string' ? msg.payload : '';
        node.status({ fill: 'blue', shape: 'dot', text: 'sendet …' });
        const r = await call(node.server, 'POST', '/mail', {
          model,
          recordId: id,
          to: fill(node.to, msg).trim() || undefined,
          toContact: node.toContact,
          subject,
          message,
          attachPdf: node.attachPdf,
        });
        msg.mail = r;
        node.status({ fill: 'green', shape: 'dot', text: 'an ' + r.to.join(', ').slice(0, 36) });
        send(msg);
        done();
      } catch (err) {
        fail(node, msg, done, err);
      }
    });
  }
  RED.nodes.registerType('kraken-mail', KrakenMail);
};
