'use strict';
const { call, fill, fail } = require('./client');

/**
 * Benachrichtigung an Kraken-Benutzer – jeder bekommt sie so, wie er es eingestellt hat (in der App und/oder per E-Mail).
 * Empfänger: Rollen und/oder Logins (kommagetrennt, Platzhalter erlaubt) oder msg.notify = { roles, logins, users }.
 */
module.exports = function (RED) {
  function KrakenNotify(n) {
    RED.nodes.createNode(this, n);
    const node = this;
    node.server = RED.nodes.getNode(n.server);
    node.roles = n.roles;
    node.logins = n.logins;
    node.employees = n.employees;
    node.title = n.title;
    node.text = n.text;
    node.url = n.url;
    // Arbeitsauftrag: bei Abwesenheit auch an die Vertretung (nichts Privates wie ein persönlicher Wochenplan)
    node.deputy = !!n.deputy;
    const list = (v) =>
      String(v || '')
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
    node.on('input', async (msg, send, done) => {
      try {
        const extra = msg.notify && typeof msg.notify === 'object' ? msg.notify : {};
        const roles = [...list(fill(node.roles, msg)), ...(extra.roles || [])];
        const logins = [...list(fill(node.logins, msg)), ...(extra.logins || [])];
        const users = (extra.users || []).map(Number).filter(Number.isInteger);
        const employees = [...list(fill(node.employees, msg)), ...(extra.employees || [])].map(Number).filter(Number.isInteger);
        const title = fill(node.title, msg).trim() || (typeof msg.topic === 'string' ? msg.topic : '');
        if (!title) throw new Error('Kein Betreff: im Baustein eintragen oder msg.topic setzen');
        const body = node.text ? fill(node.text, msg) : typeof msg.payload === 'string' ? msg.payload : undefined;
        // Link: angegeben, sonst der Datensatz aus dem Ereignis (msg.kraken)
        let url = node.url ? fill(node.url, msg).trim() : '';
        if (!url && msg.kraken && msg.kraken.model && msg.kraken.id) url = '/m/' + msg.kraken.model + '/' + msg.kraken.id;
        const res = await call(node.server, 'POST', '/notifications', {
          title,
          body,
          url: url || undefined,
          roles: roles.length ? roles : undefined,
          logins: logins.length ? logins : undefined,
          users: users.length ? users : undefined,
          employees: employees.length ? employees : undefined,
          topic: node.deputy ? 'nodered.work' : 'nodered',
          model: msg.kraken && msg.kraken.model,
          recordId: msg.kraken && Number.isInteger(Number(msg.kraken.id)) ? Number(msg.kraken.id) : undefined,
        });
        msg.notified = res.recipients;
        node.status({ fill: res.recipients ? 'green' : 'yellow', shape: 'dot', text: res.recipients + ' Empfänger' });
        send(msg);
        done();
      } catch (err) {
        fail(node, msg, done, err);
      }
    });
  }
  RED.nodes.registerType('kraken-notify', KrakenNotify);
};
