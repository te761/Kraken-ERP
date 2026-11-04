'use strict';
module.exports = function (RED) {
  function KrakenConfig(n) {
    RED.nodes.createNode(this, n);
    this.name = n.name;
    this.url = n.url;
  }
  RED.nodes.registerType('kraken-config', KrakenConfig, { credentials: { apiKey: { type: 'password' } } });
  require('./client').registerEditorApi(RED);
};
