"use strict";

const net = require("node:net");
const tls = require("node:tls");
const dns = require("node:dns");
const http = require("node:http");
const https = require("node:https");
const http2 = require("node:http2");
const dgram = require("node:dgram");
const child = require("node:child_process");
const Module = require("node:module");

function blocked(name) {
  const error = new Error(`network is disabled (${name})`);
  error.code = "ENETUNREACH";
  return error;
}

function deny(name) {
  return function networkDisabled() {
    throw blocked(name);
  };
}

function replace(object, key, name) {
  if (!object || typeof object[key] !== "function") return;
  try {
    object[key] = deny(name);
  } catch {
    /* some exports are read-only */
  }
}

replace(net, "connect", "net.connect");
replace(net, "createConnection", "net.createConnection");
replace(net.Socket && net.Socket.prototype, "connect", "net.Socket.connect");
replace(tls, "connect", "tls.connect");
replace(tls.TLSSocket && tls.TLSSocket.prototype, "connect", "tls.TLSSocket.connect");
for (const key of ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveMx", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
  replace(dns, key, `dns.${key}`);
  replace(dns.promises, key, `dns.promises.${key}`);
}
replace(http, "request", "http.request");
replace(http, "get", "http.get");
replace(https, "request", "https.request");
replace(https, "get", "https.get");
replace(http2, "connect", "http2.connect");
replace(dgram, "createSocket", "dgram.createSocket");
for (const key of ["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"]) replace(child, key, `child_process.${key}`);
globalThis.fetch = deny("fetch");

const allowed = new Set(["fs", "node:fs", "path", "node:path"]);
const original = Module.prototype.require;
Module.prototype.require = function requireLimited(id) {
  if (allowed.has(id)) return original.apply(this, arguments);
  throw new Error(`package installs and other modules are not available (${id})`);
};
