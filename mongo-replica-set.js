// mongo-replica-set.js: initiates (or repairs) the one-node replica set rs0 of
// the local MongoDB, so that transactions work.
//
// Run by mongodb-seed with mongosh as root, directly connected to mongodb:27017
// (directConnection=true), before the restore. Idempotent: an initiated set whose
// single member already has the wanted host is left unchanged.
//
// Wanted member host: HOST_IP:MONGO_HOST_PORT (the address host apps and the
// tenant connection string use), or mongodb:27017 when HOST_IP is empty.
//
// Any failure exits 1, so the seed stops before the restore and no app starts.
// Messages never contain a connection string, a password or the keyfile.

const SET_NAME = 'rs0';
const NOT_YET_INITIALIZED = 94;
const WAIT_MS = 60 * 1000;
const POLL_INTERVAL_MS = 1000;

const hostIp = (process.env.HOST_IP || '').trim();
const hostPort = (process.env.MONGO_HOST_PORT || '').trim() || '27017';
const wanted = hostIp ? `${hostIp}:${hostPort}` : 'mongodb:27017';
// One 60 s budget for the whole step, including the wait for primary.
const deadline = Date.now() + WAIT_MS;

function fail(message) {
  print(message);
  quit(1);
}

function failNotPrimary() {
  fail(
    `replica set ${SET_NAME} not primary after ${WAIT_MS / 1000}s (member ${wanted}); ` +
      `check that ${wanted} reaches this container (HOST_IP in .env)`
  );
}

// The set config stored on this node, or null when it was never initiated.
// Read from local.system.replset rather than rs.conf(): replSetGetConfig
// refuses to answer when the node cannot find itself in the config (e.g. after
// an IP change), and rs.status() answers NotYetInitialized for an initiated
// node until it has loaded its config after a restart.
function storedConfig() {
  return db.getSiblingDB('local').getCollection('system.replset').findOne();
}

// The rs.status() error code, or 0 when it answers.
function statusCode() {
  try {
    rs.status();
    return 0;
  } catch (e) {
    if (typeof e.code !== 'number') {
      throw e;
    }
    return e.code;
  }
}

// An initiated node loads its stored config shortly after start-up (longer
// when its old member host no longer resolves); until then it refuses a reconfig.
function waitForStoredConfigLoaded() {
  while (statusCode() === NOT_YET_INITIALIZED) {
    if (Date.now() >= deadline) {
      failNotPrimary();
    }
    sleep(POLL_INTERVAL_MS);
  }
}

function waitForPrimary() {
  while (!db.hello().isWritablePrimary) {
    if (Date.now() >= deadline) {
      failNotPrimary();
    }
    sleep(POLL_INTERVAL_MS);
  }
  print(`replica set ${SET_NAME} primary ready`);
}

function initiate() {
  const code = statusCode();
  if (code !== NOT_YET_INITIALIZED) {
    rs.status(); // rethrows the unexpected error
    fail(`replica set ${SET_NAME} reports a status but has no stored config; fix it by hand`);
  }
  rs.initiate({ _id: SET_NAME, members: [{ _id: 0, host: wanted }] });
  print(`replica set ${SET_NAME} initiated (member ${wanted})`);
}

function repair(conf) {
  waitForStoredConfigLoaded();
  if (conf.members.length === 1 && conf.members[0].host === wanted) {
    print(`replica set ${SET_NAME} already initiated (member ${wanted})`);
    return;
  }
  const old = conf.members.map((m) => m.host).join(',');
  const members = [{ _id: conf.members[0]._id, host: wanted }];
  // Force: the old member may no longer map to this node, so there is no
  // primary that could accept a normal reconfig. The command is sent directly
  // because the rs.reconfig() helper first reads the config through
  // replSetGetConfig, which such a node refuses.
  // mongosh throws a MongoServerError when the server refuses (ok: 0); the
  // top-level catch prints its code name and message.
  db.adminCommand({
    replSetReconfig: { ...conf, members, version: conf.version + 1 },
    force: true,
  });
  print(`replica set ${SET_NAME} member changed from ${old} to ${wanted}`);
}

function ensureReplicaSet() {
  const conf = storedConfig();
  if (conf === null) {
    initiate();
  } else if (conf._id !== SET_NAME) {
    fail(
      `replica set name is ${conf._id}, expected ${SET_NAME}; ` +
        'remove the mongo_data volume or fix it by hand'
    );
  } else {
    repair(conf);
  }
  waitForPrimary();
}

if (!hostIp) {
  print(
    'HOST_IP not set: replica-set member is mongodb:27017, reachable only inside the ' +
      "compose network; run 'source run.sh' or set HOST_IP in .env for host apps"
  );
}

try {
  ensureReplicaSet();
} catch (e) {
  // Code name and server message only; never the connection string.
  fail(
    `replica set ${SET_NAME} setup failed (member ${wanted}): ` +
      `${e.codeName || e.name}: ${e.errmsg || e.message}`
  );
}
