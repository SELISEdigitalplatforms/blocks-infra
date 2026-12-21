// mongo-rs.js — healthcheck of the deploy/ mongodb service (profile mongodb).
//
// The bundled MongoDB runs as the one-node replica set rs0, because MongoDB allows transactions only on
// a replica set (the OS Data gateway's all-or-nothing batch requests use them). This script, run by the
// container's healthcheck, initiates rs0 the first time (member mongodb:27017, the address the services
// use on the compose network) and reports healthy only when this node is the writable primary.
// Idempotent: an initiated set is never changed.
//
//   mongosh --nodb --quiet /etc/blocks/mongo-rs.js     (inside the container; exit 0 = primary)
//
// Signs in with the image's root user (MONGO_INITDB_ROOT_USERNAME/PASSWORD from the environment), so no
// password is on a command line. Messages never contain a connection string or a password.
'use strict';
const SET = 'rs0';
const MEMBER = 'mongodb:27017';
const NOT_YET_INITIALIZED = 94;

function code(fn) {   // the server error code of fn(), 0 when it succeeds
  try { const r = fn(); return r && r.ok === 0 ? (r.code || -1) : 0; } catch (e) { return typeof e.code === 'number' ? e.code : -1; }
}

try {
  const admin = new Mongo('mongodb://127.0.0.1:27017/?directConnection=true').getDB('admin');
  admin.auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD);
  if (code(() => admin.runCommand({ replSetGetStatus: 1 })) === NOT_YET_INITIALIZED) {
    admin.runCommand({ replSetInitiate: { _id: SET, members: [{ _id: 0, host: MEMBER }] } });
    print('replica set ' + SET + ' initiated (member ' + MEMBER + ')');
  }
  const hello = admin.runCommand({ hello: 1 });
  if (hello.setName !== SET) { print('not replica set ' + SET + ' (set: ' + (hello.setName || 'none') + ')'); quit(1); }
  if (!hello.isWritablePrimary) { print('replica set ' + SET + ': not primary yet'); quit(1); }
  quit(0);
} catch (e) {
  print('mongodb not ready: ' + (e.codeName || e.name) + (e.code ? ' (' + e.code + ')' : ''));
  quit(1);
}
