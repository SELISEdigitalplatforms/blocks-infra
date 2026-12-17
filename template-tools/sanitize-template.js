// sanitize-template.js — runs against the SCRATCH copy of the template (never the source).
// Removes what must not travel to a client: the source environment's API keys, passwords,
// connection strings and third-party credentials. Key NAMES are printed, values never.
//
//   mongosh "$SCRATCH_URI" --quiet --file sanitize-template.js
'use strict';

const root = db.getSiblingDB('BlocksRootDb');
const conf = db.getSiblingDB('BlocksConfiguration');
const blanked = [];

// A key of a secret document whose value is a credential of the source environment.
const SENSITIVE_KEY = /(secret|password|passwd|apikey|api_key|accesskey|access_key|accesstoken|access_token|connectionstring|encryptionkey|privatekey|webhooksecret|token)$/i;
const NOT_SENSITIVE = /(url|uri|endpoint|path|name|lifetime|minutes|seconds|expiry|expiration|type|mode)$/i;
const ALWAYS_BLANK = /^(AZURE_.*_LMT|AZURE_LMT_.*|Rollbar:.*|SnsConfigurationName)$/i;
const KEEP = /^(Salt|RootTenantId|root_tenant_id|FrontendRuntime:.*)$/i;

function scrubFlat(obj, label) {
  // obj: nested object (KeyValueStores.Value / Secrets.KeyPairs). Returns a $set map of dotted paths.
  const set = {};
  (function walk(o, path) {
    for (const [k, v] of Object.entries(o || {})) {
      const p = path ? path + '.' + k : k;
      const flat = p.replace(/\./g, ':');
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !v._bsontype) { walk(v, p); continue; }
      if (typeof v !== 'string' || v === '' || KEEP.test(flat)) continue;
      if (ALWAYS_BLANK.test(flat) || (SENSITIVE_KEY.test(k) && !NOT_SENSITIVE.test(k))) {
        set[p] = '';
        blanked.push(label + ' ' + flat);
      }
    }
  })(obj, '');
  return set;
}

function prefix(set, pre) { const o = {}; for (const [k, v] of Object.entries(set)) o[pre + '.' + k] = v; return o; }

for (const d of [root, conf]) {
  d.KeyValueStores.find({ Key: /^blocks-secret-/ }).forEach(doc => {
    const set = scrubFlat(doc.Value, d.getName() + '.KeyValueStores[' + doc.Key + ']');
    if (Object.keys(set).length) d.KeyValueStores.updateOne({ _id: doc._id }, { $set: prefix(set, 'Value') });
  });
  d.Secrets.find({ SecretKey: /^blocks-/ }).forEach(doc => {
    const set = scrubFlat(doc.KeyPairs, d.getName() + '.Secrets[' + doc.SecretKey + ']');
    if (Object.keys(set).length) d.Secrets.updateOne({ _id: doc._id }, { $set: prefix(set, 'KeyPairs') });
  });
  // Storage configs reference the source environment's vault entries: the install configures its own.
  const st = d.KeyValueStores.deleteMany({ Key: /^storage-config:/ });
  if (st.deletedCount) blanked.push(d.getName() + '.KeyValueStores storage-config:* removed (' + st.deletedCount + ')');
  const sc = d.StorageConfigurations.deleteMany({});
  if (sc.deletedCount) blanked.push(d.getName() + '.StorageConfigurations removed (' + sc.deletedCount + ')');
  const mail = d.MailServerConfigurations.updateMany({}, { $set: { AccountPassword: '', AccountPasswordReference: null } });
  if (mail.modifiedCount) blanked.push(d.getName() + '.MailServerConfigurations AccountPassword');
}

// Field-level credentials in configuration collections.
const FIELD_RULES = [
  ['SocialLoginCredentials', { ClientSecret: '', IsDisabled: true }],
  ['BlocksLLMModelConfigs', { ApiKey: '' }],
  ['BlocksLLMModelProviders', { ApiKey: '' }],
  ['BlocksManagedServices', { ServiceBusConnectionString: '', ServiceBusConnectionStringReference: null }],
  ['CaptchaConfigurations', { SecretKey: '', ApiKey: '' }],
  ['BlocksAgentTools', { ApiKey: '' }],
  ['BlocksAgentOpenTools', { ApiKey: '' }],
];
for (const [coll, set] of FIELD_RULES) {
  const present = Object.keys(set).filter(f => root[coll].countDocuments({ [f]: { $exists: true } }) > 0);
  if (!present.length) continue;
  const s = {}; present.forEach(f => { s[f] = set[f]; });
  const r = root[coll].updateMany({}, { $set: s });
  blanked.push('BlocksRootDb.' + coll + ' ' + present.join(',') + ' (' + r.matchedCount + ' docs)');
}

// Vault references (Blocks.Secrets ids) point into the SOURCE environment's SecretStore / Key Vault,
// which a client never has. An empty reference makes IAM and the other apps use the inline value;
// configure.js sets fresh inline secrets for the platform clients on every install.
const REF_FIELD = /(SecretReference|PasswordReference|PrivateKeyReference|ConnectionStringReference|SecretId)$/;
for (const d of [root, conf]) {
  for (const coll of d.getCollectionNames()) {
    if (coll.startsWith('system.')) continue;
    let n = 0;
    d.getCollection(coll).find({}).forEach(doc => {
      const set = {};
      for (const [k, v] of Object.entries(doc)) if (REF_FIELD.test(k) && v) set[k] = null;
      if (Object.keys(set).length) { d.getCollection(coll).updateOne({ _id: doc._id }, { $set: set }); n++; }
    });
    if (n) blanked.push(d.getName() + '.' + coll + ' vault references cleared (' + n + ' docs)');
  }
}

// Template accounts: keep only people rows of the users that are in the template.
const userIds = root.Users.distinct('_id');
const pp = root.ProjectPeoples.deleteMany({ UserId: { $nin: userIds } });
// Per-session state of the kept accounts.
root.Users.updateMany({}, { $set: {
  FailedLoginCount: 0, FailedMfaCount: 0, LockoutUntilUtc: null, LastLoggedInDeviceInfo: null,
  LastLoggedInTime: null, LogInCount: 0, LastUsedOrganizationId: null,
} });

print('sanitize: users kept ' + userIds.length + ', project-people rows removed ' + pp.deletedCount);
print('sanitize: blanked/removed ' + blanked.length + ' item(s):');
blanked.forEach(b => print('  - ' + b));
