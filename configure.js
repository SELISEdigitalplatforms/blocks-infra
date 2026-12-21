// configure.js — apply ONE client's configuration to a restored Blocks template.
//
// Idempotent: runs after every seed restore (mongodb-seed container) and can be run by hand
// against any MongoDB that holds BlocksRootDb + BlocksConfiguration:
//
//   mongosh --quiet "mongodb://<user>:<pass>@<host>/BlocksRootDb?authSource=admin" scripts/configure.js
//
// Every input comes from the environment (written by `blocks deploy` into .configure.env).
// Generated values (client secrets, certificate passwords) are derived from INSTALL_SECRET with
// HMAC-SHA256, so every run of one install produces the same values and no second run rotates
// anything behind the apps' back. Nothing secret is printed.
//
// Steps
//   1  service URLs           every template host (dev-*.blocksdevelopers.com, api gateway, ...)
//                             rewritten to https://<svc>.<DOMAIN> in all configuration documents
//   2  platform OIDC clients  IdentityProviders + OidcClientRegistrations (blocks-*): install-own
//                             inline secret, vault reference cleared, redirect/issuer URLs;
//                             the CLI's public device-flow client (CLI_CLIENT_ID) updated, replaced or added
//   3  root client credential install-own inline secret (used by `blocks` for the bootstrap)
//   4  tenants                DB connection string, root tenant domains / issuer / JWT certificate
//   5  service secrets        blocks-secret-* (KeyValueStores + legacy Secrets): domain, cookie
//                             domain, CSP storage host, instance discovery values (FrontendRuntime:BLOCKS_*)
//   6  identity               account-action links (activation / password reset e-mails)
//   7  mail                   the platform's default outbound mail server (no password: setup.sh mail, step 5)
//   8  report                 hosts that have no local service (left as they are)
'use strict';
const crypto = require('crypto');

// ---------------------------------------------------------------- inputs
function env(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback === undefined) throw new Error('configure.js: environment variable ' + name + ' is required');
    return fallback;
  }
  return v;
}
const DOMAIN          = env('DOMAIN').toLowerCase();
const ROOT_TENANT_ID  = env('ROOT_TENANT_ID', 'f080a1bea04280a72149fd689d50a48c');
const INSTALL_SECRET  = env('INSTALL_SECRET');
const TENANT_DB_CONN  = env('TENANT_DB_CONNECTION_STRING');
const IAM_INTERNAL    = env('IAM_INTERNAL_URL', 'http://iam-api:5000');
const PUBLIC_PFX_URL  = env('PUBLIC_PFX_URL', 'http://blocks-proxy/local-certificates/blocks-public.pfx');
const CSP_STORAGE_SRC = env('CSP_STORAGE_SRC', '');   // empty = leave the template's CSP as it is
// CLI sign-in and instance discovery (GET https://os.<DOMAIN>/.well-known/blocks.json). setup.sh validates
// these and exports them resolved; the same defaults apply when this file is run by hand.
const CLI_DEFAULT_ID  = '4a633b13-1108-4fbf-84fd-b196c9dcdee2';   // SELISE cloud's CLI client = the CLI's compiled default
const CLI_CLIENT_ID   = env('CLI_CLIENT_ID', CLI_DEFAULT_ID);
const INSTANCE_NAME   = env('INSTANCE_NAME', DOMAIN);
const PUBLIC_API_IN   = env('PUBLIC_API_BASE_URL', '');           // empty = the OS host (os-host routing)
const API_ROUTING     = env('API_ROUTING', PUBLIC_API_IN ? 'gateway' : 'os-host');
if (!/^(gateway|os-host)$/.test(API_ROUTING)) throw new Error("configure.js: API_ROUTING must be gateway or os-host (got '" + API_ROUTING + "')");

// Every Blocks service / app the template points at. <NAME>_URL overrides https://<name>.<DOMAIN>.
const SERVICE_ENV = {
  os: 'OS_URL', iam: 'IAM_URL', release: 'RELEASE_URL', utilities: 'UTILITIES_URL',   // core: always deployed
  agents: 'AGENTS_URL', studio: 'STUDIO_URL',
};
const URL = {};
for (const [s, v] of Object.entries(SERVICE_ENV)) URL[s] = env(v, 'https://' + s + '.' + DOMAIN).replace(/\/+$/, '');
// The five old services are areas of blocks-os-net-react now: one host, /api/<area>/...
// "one" was the merged console's dev host, "idp" an alias of IAM.
for (const a of ['data', 'logic', 'localization', 'monitor', 'console', 'one']) URL[a] = URL.os;
URL.idp = URL.iam;
const IAM = URL.iam;
const PUBLIC_API_BASE_URL = (PUBLIC_API_IN || URL.os).replace(/\/+$/, '');
// Hosts that answer in this install (root tenant Applications): the core four, plus every optional
// service whose URL was set explicitly.
const DEPLOYED = ['os', 'iam', 'release', 'utilities']
  .concat(Object.keys(SERVICE_ENV).slice(4).filter(s => process.env[SERVICE_ENV[s]]));

const root = db.getSiblingDB('BlocksRootDb');
const conf = db.getSiblingDB('BlocksConfiguration');
const now  = new Date();
const derive = (label, len) => crypto.createHmac('sha256', INSTALL_SECRET).update(label).digest('hex').slice(0, len || 32);

print('=== configure.js  domain=' + DOMAIN + '  root tenant=' + ROOT_TENANT_ID + ' ===');

// ---------------------------------------------------------------- 1. service URLs
// Old gateway (api.<domain>/<area>/v<n>/...) → the area on the merged host, or the service's own host.
const GATEWAY_AREA = {
  os: ['os', 'os'], data: ['os', 'data'], uds: ['os', 'data'], logic: ['os', 'logic'], communication: ['os', 'logic'],
  localization: ['os', 'localization'], uilm: ['os', 'localization'], monitor: ['os', 'monitor'], alert: ['os', 'monitor'],
  iam: ['iam', ''], idp: ['iam', ''], identity: ['iam', ''], release: ['release', ''], cloudbuild: ['release', ''],
  utilities: ['utilities', ''], agents: ['agents', ''], studio: ['studio', ''],
};
const CLOUD = '(?:blocksdevelopers|seliseblocks)\\.com';
const GATEWAY_RE = new RegExp('https?://(?:(?:dev|stg)-)?api\\.' + CLOUD + '/([a-z]+)/v\\d+(?=/|$)', 'gi');
const GATEWAY_ROOT_RE = new RegExp('https?://(?:(?:dev|stg)-)?api\\.' + CLOUD + '(?![\\w.-])', 'gi');
const SERVICE_RE = new RegExp('https?://(?:(?:dev|stg)-)?(os|iam|data|logic|localization|monitor|release|utilities|agents|studio|console|one|idp)(?:-\\d+)?\\.' + CLOUD + '(?::\\d+)?', 'gi');
const LOCALHOST_IAM_RE = /https?:\/\/(?:localhost|127\.0\.0\.1):5000/g;
const LEFT_RE = new RegExp('[a-z0-9-]+\\.' + CLOUD, 'i');

function rewriteString(s, isIdp) {
  let o = s.replace(GATEWAY_RE, (m, area) => {
    const g = GATEWAY_AREA[area.toLowerCase()];
    if (!g) return m;
    return URL[g[0]] + '/api' + (g[1] ? '/' + g[1] : '');
  });
  o = o.replace(GATEWAY_ROOT_RE, URL.os);
  o = o.replace(SERVICE_RE, (m, svc) => URL[svc.toLowerCase()]);
  if (isIdp) o = o.replace(LOCALHOST_IAM_RE, IAM);
  return o;
}
// Fields never rewritten: ids, credentials, deny/allow lists that name external hosts on purpose.
const SKIP_FIELD = /^(_id|ClientSecret|Password|AccountPassword|PrivateKey|Salt|CreatedDate|LastUpdatedDate|Csp|BlockedCustomDeploymentDomain|CnameRecordDomain|KbtclIdentifier)$|^Csp:/;
const left = new Set();
function rewriteValue(v, isIdp, path) {
  if (typeof v === 'string') {
    const nv = rewriteString(v, isIdp);
    const m = nv.match(LEFT_RE); if (m) left.add(m[0].toLowerCase() + '  (' + path + ')');
    return nv;
  }
  if (Array.isArray(v)) {
    const a = v.map((x, i) => rewriteValue(x, isIdp, path));
    return a.every(x => typeof x === 'string') ? Array.from(new Set(a)) : a;   // port variants collapse
  }
  if (v && typeof v === 'object' && !(v instanceof Date) && !v._bsontype) {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = SKIP_FIELD.test(k) ? x : rewriteValue(x, isIdp, path + '.' + k);
    return o;
  }
  return v;
}
const URL_COLLECTIONS = [
  'Secrets', 'KeyValueStores', 'OidcClientRegistrations', 'IdentityProviders', 'Tenants', 'IdentityConfigurations',
  'AuthenticationConfigurations', 'IamConfigurations', 'BlocksServicesHealthConfigurations', 'MonitorConfigurations',
  'BlocksManagedServices', 'SignupLinkConfigurations', 'EmailTemplates', 'MailTemplates', 'HtmlTemplates',
  'MessageTemplates', 'CaptchaConfigurations', 'SocialLoginCredentials', 'DataGatewayInstances', 'BlocksClientConfigs',
  'BlocksAgentTools', 'BlocksAgentOpenTools', 'HostingProviders', 'LmtArchiveRestoreConfigurations',
];
for (const d of [root, conf]) {
  const existing = new Set(d.getCollectionNames());
  let docs = 0;
  for (const coll of URL_COLLECTIONS) {
    if (!existing.has(coll)) continue;
    const isIdp = coll === 'IdentityProviders' || coll === 'OidcClientRegistrations';
    d.getCollection(coll).find({}).forEach(doc => {
      const set = {};
      for (const [k, v] of Object.entries(doc)) {
        if (SKIP_FIELD.test(k)) continue;
        const nv = rewriteValue(v, isIdp, d.getName() + '.' + coll + ' ' + (doc.Key || doc.SecretKey || doc.Name || doc.ClientName || doc.Provider || doc._id) + ' ' + k);
        if (JSON.stringify(nv) !== JSON.stringify(v)) set[k] = nv;
      }
      if (Object.keys(set).length) { d.getCollection(coll).updateOne({ _id: doc._id }, { $set: set }); docs++; }
    });
  }
  print('1    ' + d.getName() + ': URLs rewritten in ' + docs + ' document(s)');
}

// ---------------------------------------------------------------- 2. platform OIDC clients
// Provider / client name → the host whose console signs in with it.
function serviceOf(name) {
  const n = String(name || '').toLowerCase().replace(/^blocks[- ]/, '').trim();
  return URL[n] ? n : null;
}
let idpN = 0, regN = 0;
root.IdentityProviders.find({ Provider: /^blocks-/i }).forEach(p => {
  const svc = serviceOf(p.Provider);
  const clientId = p.ClientId || p._id;
  const set = {
    ClientSecret: derive('oidc:' + clientId),
    ClientSecretReference: null,
    Issuer: IAM,
    AuthorizationUrl: IAM + '/api/oidc/authorize?tenant_id=' + ROOT_TENANT_ID,
    TokenUrl: IAM_INTERNAL + '/api/oidc/token?tenant_id=' + ROOT_TENANT_ID,   // server-side exchange stays in-network
    UserInfoUrl: IAM + '/api/auth/userinfo?tenant_id=' + ROOT_TENANT_ID,
    JwksUri: IAM + '/' + ROOT_TENANT_ID + '/.well-known/jwks.json',
    WellKnownUrl: IAM + '/' + ROOT_TENANT_ID + '/.well-known/openid-configuration',
    LastUpdatedDate: now,
  };
  if (svc) set.RedirectUris = [URL[svc] + '/login/callback'];
  root.IdentityProviders.updateOne({ _id: p._id }, { $set: set });
  idpN++;
});
// The CLI client: matched by its id (configured or SELISE default) or its name, never by redirect URI.
// It is a public device-flow client, so the loop below (which gives every platform client a secret) skips it.
const CLI_IDS = Array.from(new Set([CLI_CLIENT_ID, CLI_DEFAULT_ID]));
const CLI_FILTER = { $or: [{ _id: { $in: CLI_IDS } }, { ClientId: { $in: CLI_IDS } }, { ClientName: /^blocks[ -]cli$/i }] };
const cliMatches = root.OidcClientRegistrations.find(CLI_FILTER).toArray();
const isCli = new Set(cliMatches.map(d => String(d._id)));
root.OidcClientRegistrations.find({ $or: [{ ClientName: /^blocks[- ]/i }, { ClientName: 'Device flow root' }] }).forEach(r => {
  if (isCli.has(String(r._id))) return;
  const svc = serviceOf(r.ClientName);
  const clientId = r.ClientId || r._id;
  const redirects = (r.RedirectUris || []).filter(u => !LEFT_RE.test(u));
  if (svc) redirects.unshift(URL[svc] + '/login/callback');
  root.OidcClientRegistrations.updateOne({ _id: r._id }, { $set: {
    ClientSecret: derive('oidc:' + clientId),
    ClientSecretReference: null,
    RedirectUris: Array.from(new Set(redirects)),
    ExternalDiscoveryEndpoint: IAM + '/' + ROOT_TENANT_ID + '/.well-known/openid-configuration',
    LastUpdatedDate: now,
  } });
  regN++;
});
print('2    platform OIDC clients: ' + idpN + ' identity provider(s), ' + regN + ' registration(s)');

// IAM finds a client by _id (ItemId), so the CLI registration's _id and ClientId are both CLI_CLIENT_ID.
// Device flow (IsDeviceFlowClient) allows the device_code and refresh_token grants; public, no secret.
const CLI_FIELDS = {
  ClientId: CLI_CLIENT_ID,
  ClientName: 'Blocks CLI',
  ClientSecret: null,
  ClientSecretReference: null,
  ClientType: 'public',
  TokenEndpointAuthMethod: 'none',
  RedirectUris: [],
  PostLogoutRedirectUris: [],
  AllowedScopes: ['openid', 'profile', 'offline_access'],
  IsActive: true,
  IsDeviceFlowClient: true,
  ExternalDiscoveryEndpoint: IAM + '/' + ROOT_TENANT_ID + '/.well-known/openid-configuration',
  LastUpdatedDate: now,
};
const cliKeep = cliMatches.find(d => String(d._id) === CLI_CLIENT_ID);
if (cliKeep) {
  // Keep the registration that already has the configured id; drop any other CLI registration.
  const others = cliMatches.filter(d => d !== cliKeep).map(d => d._id);
  if (others.length) root.OidcClientRegistrations.deleteMany({ _id: { $in: others } });
  root.OidcClientRegistrations.updateOne({ _id: cliKeep._id }, { $set: CLI_FIELDS });
  print('2    cli: updated (ClientId: ' + CLI_CLIENT_ID + ')' + (others.length ? ', ' + others.length + ' other CLI registration(s) removed' : ''));
} else {
  // Replace a CLI registration with another id (e.g. a source environment's), or add one cloned from a
  // platform registration of the template, so the fields this script does not set have working values.
  const base = cliMatches[0]
    || root.OidcClientRegistrations.findOne({ ClientName: /^blocks[ -]os$/i })
    || root.OidcClientRegistrations.findOne({ $or: [{ ClientName: /^blocks[- ]/i }, { ClientName: 'Device flow root' }], _id: { $nin: cliMatches.map(d => d._id) } });
  if (!base) {
    print('2    SKIP cli: no template registration');
  } else {
    const doc = Object.assign({}, base, CLI_FIELDS, { _id: CLI_CLIENT_ID, CreatedDate: now });
    if (!cliMatches.length) {
      // Cloned from a console client: none of its console sign-in behaviour applies to the CLI.
      Object.assign(doc, { RegisterAsIdentityProvider: false, IsAutoRedirect: false, FrontChannelLogoutUri: null, BackChannelLogoutUri: null });
    }
    if (cliMatches.length) root.OidcClientRegistrations.deleteMany({ _id: { $in: cliMatches.map(d => d._id) } });
    root.OidcClientRegistrations.insertOne(doc);
    print('2    cli: ' + (cliMatches.length ? 'replaced' : 'inserted') + ' (ClientId: ' + CLI_CLIENT_ID + ')');
  }
}

// ---------------------------------------------------------------- 3. root client credential
let credN = 0;
root.ClientCredentials.find({ Name: { $in: ['root', 'uilm-seeder'] } }).forEach(c => {
  root.ClientCredentials.updateOne({ _id: c._id }, { $set: {
    ClientSecret: derive('client-credential:' + c._id), ClientSecretReference: null, LastUpdatedDate: now,
  } });
  credN++;
});
print('3    client credentials: ' + credN);

// ---------------------------------------------------------------- 4. tenants
let r = root.Tenants.updateMany({}, { $set: { DbConnectionString: TENANT_DB_CONN } });
print('4    tenant DB connection: ' + r.matchedCount + ' tenant(s)');
r = root.Tenants.updateOne({ TenantId: ROOT_TENANT_ID }, { $set: {
  Applications: DEPLOYED.map(s => ({ Domain: URL[s], CookieDomain: DOMAIN, IsDomainVerified: true })),
  'JwtTokenParameters.Issuer': IAM + '/' + ROOT_TENANT_ID,
  'JwtTokenParameters.Audiences': [IAM],
  'JwtTokenParameters.PublicCertificatePath': PUBLIC_PFX_URL,
  // 3 = MongoDB (TenantCertificates), 1 = Azure Key Vault; setup.sh stores the private certificate there.
  'JwtTokenParameters.CertificateStorageType': /^keyvault$/i.test(env('CERT_STORAGE', 'mongodb')) ? 1 : 3,
  'JwtTokenParameters.PrivateCertificatePassword': derive('jwt:private'),
  'JwtTokenParameters.PublicCertificatePassword': derive('jwt:public'),
  IsRootTenant: true,
  IsDisabled: false,
  LastUpdatedDate: now,
} });
print('     root tenant domains / issuer / certificate: ' + (r.matchedCount ? 'set' : 'ROOT TENANT NOT FOUND'));
if (!r.matchedCount) quit(1);

// ---------------------------------------------------------------- 5. service secret documents
// KeyValueStores.Value is nested ({Csp:{ExtraConnectSrc}}), Secrets.KeyPairs is flat ("Csp:ExtraConnectSrc").
function setKey(container, base, flatKey, value, onlyIfPresent) {
  const parts = flatKey.split(':');
  const hasFlat = container && Object.prototype.hasOwnProperty.call(container, flatKey);
  let node = container, nestedPresent = true;
  for (const p of parts) { if (node && typeof node === 'object' && p in node) node = node[p]; else { nestedPresent = false; break; } }
  if (onlyIfPresent && !hasFlat && !nestedPresent) return null;
  if (hasFlat || base === 'KeyPairs') return [base + '.' + flatKey, value];
  // A new key follows its siblings: flat when the document already keeps this section flat.
  const flatSiblings = !nestedPresent && parts.length > 1 && container &&
    Object.keys(container).some(k => k.startsWith(parts[0] + ':'));
  if (flatSiblings) return [base + '.' + flatKey, value];
  return [base + '.' + parts.join('.'), value];
}
// Keys removed from every service secret document, flat ("A:B") or nested ({A:{B}}), when present.
function unsetKey(container, base, flatKey) {
  const out = [];
  if (container && Object.prototype.hasOwnProperty.call(container, flatKey)) out.push(base + '.' + flatKey);
  const parts = flatKey.split(':');
  let node = container, present = true;
  for (const p of parts) { if (node && typeof node === 'object' && p in node) node = node[p]; else { present = false; break; } }
  if (present && base !== 'KeyPairs') out.push(base + '.' + parts.join('.'));
  return out;
}
// An update with only the non-empty operators ($set {} is rejected by MongoDB).
const ops = (set, unset) => Object.assign({}, Object.keys(set).length ? { $set: set } : {}, Object.keys(unset).length ? { $unset: unset } : {});
const SECRET_REMOVE = [
  'FrontendRuntime:BLOCKS_PLATFORM_VERSION',   // written by the release pipeline or left unset; never the template's
];
const SECRET_SETTINGS = [
  // [key, value, onlyIfPresent]
  ['IamCookieDomain', DOMAIN, true],
  ['IamDomain', IAM, true],
  ['RootTenantId', ROOT_TENANT_ID, true],
  ['root_tenant_id', ROOT_TENANT_ID, true],
  ['AlertServiceUrl', URL.os + '/api/health/ping', true],
  ['NotificationServiceUrl', URL.os + '/api/Notifier/SendSecretNotification', true],
  ['ClienCredentialsTokenEndpoint', IAM_INTERNAL + '/api/oidc/token', true],
  ['FrontendRuntime:BLOCKS_BASE_DOMAIN', DOMAIN, true],
  ['FrontendRuntime:BLOCKS_X_BLOCKS_KEY', ROOT_TENANT_ID, true],
  // Instance discovery (/.well-known/blocks.json): always written, so template values never leak through.
  ['FrontendRuntime:BLOCKS_CLI_CLIENT_ID', CLI_CLIENT_ID, false],
  ['FrontendRuntime:BLOCKS_INSTANCE_NAME', INSTANCE_NAME, false],
  ['FrontendRuntime:BLOCKS_PUBLIC_API_BASE_URL', PUBLIC_API_BASE_URL, false],
  ['FrontendRuntime:BLOCKS_API_ROUTING', API_ROUTING, false],
  ['Csp:ExtraConnectSrc', CSP_STORAGE_SRC, false],
  ['Csp:ExtraImgSrc', CSP_STORAGE_SRC, false],
  ['Csp:ExtraFrameSrc', CSP_STORAGE_SRC, false],
  ['Csp:ExtraMediaSrc', CSP_STORAGE_SRC, false],
];
for (const d of [root, conf]) {
  let n = 0;
  d.KeyValueStores.find({ Key: /^blocks-secret-/ }).forEach(doc => {
    const set = {};
    for (const [k, v, onlyIfPresent] of SECRET_SETTINGS) {
      if (k.startsWith('Csp:') && (doc.Key !== 'blocks-secret-os-net-react' || !CSP_STORAGE_SRC)) continue;
      const e = setKey(doc.Value || {}, 'Value', k, v, onlyIfPresent); if (e) set[e[0]] = e[1];
    }
    const unset = {};
    for (const k of SECRET_REMOVE) for (const p of unsetKey(doc.Value || {}, 'Value', k)) unset[p] = '';
    if (Object.keys(set).length || Object.keys(unset).length) {
      d.KeyValueStores.updateOne({ _id: doc._id }, ops(set, unset)); n++;
    }
  });
  d.Secrets.find({ SecretKey: /^blocks-/ }).forEach(doc => {
    const set = {};
    for (const [k, v, onlyIfPresent] of SECRET_SETTINGS) {
      if (k.startsWith('Csp:')) continue;
      const e = setKey(doc.KeyPairs || {}, 'KeyPairs', k, v, onlyIfPresent); if (e) set[e[0]] = e[1];
    }
    const unset = {};
    for (const k of SECRET_REMOVE) for (const p of unsetKey(doc.KeyPairs || {}, 'KeyPairs', k)) unset[p] = '';
    if (Object.keys(set).length || Object.keys(unset).length) {
      d.Secrets.updateOne({ _id: doc._id }, ops(set, unset)); n++;
    }
  });
  print('5    ' + d.getName() + ': service secret documents updated: ' + n);
}
if (!root.KeyValueStores.findOne({ Key: 'blocks-secret-os-net-react' })) {
  print('     ERROR: KeyValueStores blocks-secret-os-net-react missing — blocks-os-net-react cannot start');
  quit(1);
}

// ---------------------------------------------------------------- 6. identity: e-mail action links
for (const d of [root, conf]) {
  r = d.IdentityConfigurations.updateMany({}, { $set: { AccountActionBaseUrl: IAM } });
  print('6    ' + d.getName() + '.IdentityConfigurations AccountActionBaseUrl: ' + r.matchedCount);
}
// The root's copy still names SELISE dev's public certificate (blob storage); point it at this install's.
r = root.IdentityConfigurations.updateMany({ PublicCertificatePath: { $type: 'string', $ne: '' } },
  { $set: { PublicCertificatePath: PUBLIC_PFX_URL } });
print('6    BlocksRootDb.IdentityConfigurations PublicCertificatePath: ' + r.modifiedCount);

// ---------------------------------------------------------------- 7. default outbound mail
const MAIL_HOST = process.env.MAIL_HOST;
if (!MAIL_HOST) {
  print('7    mail: MAIL_HOST not set — skipped');
} else {
  const mail = {
    Host: MAIL_HOST,
    Port: parseInt(env('MAIL_PORT', '587'), 10),
    EnableSSL: /^(1|true|yes)$/i.test(env('MAIL_ENABLE_SSL', 'false')),
    SenderUserName: env('MAIL_USERNAME', ''),
    // No password here: `setup.sh mail` (step 5) stores it in the client's Key Vault (Blocks Secrets)
    // and sets AccountPasswordReference. Left untouched so a re-run keeps that reference.
    SenderName: env('MAIL_SENDER_NAME', 'Blocks'),
    SenderAddress: env('MAIL_SENDER_ADDRESS', 'no-reply@' + DOMAIN),
    Provider: 0, AuthenticationType: 0, SecurityMode: 0,
    IsEnableSnsConfiguration: false,
    LastUpdatedDate: now,
  };
  for (const d of [root, conf]) {
    r = d.MailServerConfigurations.updateMany({ IsDefault: true }, { $set: mail });
    print('7    ' + d.getName() + ' default mail -> ' + MAIL_HOST + ':' + mail.Port + ' (matched ' + r.matchedCount + ')');
  }
}

// ---------------------------------------------------------------- 8. report
if (left.size) {
  print('8    hosts with no service in this install (left unchanged):');
  Array.from(left).sort().slice(0, 40).forEach(x => print('       ' + x));
  if (left.size > 40) print('       ... ' + (left.size - 40) + ' more');
} else {
  print('8    no template hosts left');
}
print('=== configure.js complete ===');
