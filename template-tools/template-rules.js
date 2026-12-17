// template-rules.js — what goes into the client template seed, per collection.
//
// Used by export-template.sh (plan step, mongosh against the SOURCE database, read-only) and by
// sanitize-template.js (against the scratch copy). One rule per collection:
//
//   all            every document
//   empty          no documents; the collection and its indexes are kept (apps expect them)
//   skip           not in the template at all (backups, test data, one-off migration copies)
//   { query }      only the documents matching this filter (Extended JSON, run at the source)
//
// A collection that no rule names falls back to DEFAULT_ROOT / DEFAULT_CONFIGURATION and is
// listed as "unclassified" in the export report: classify it here before the next export.
'use strict';

const ROOT_TENANT_ID = 'f080a1bea04280a72149fd689d50a48c';

// Collections that are copies, backups or test data in the source environment.
const SKIP_PATTERNS = [
  /backup/i, /_bak$/i, /^Copy_of_/i, /^Tenants[ _]/, /^TenantsBackup/, /^TenantsIssuerBackup/,
  /^TenantConnectionUpdates_/, /_\d{2}\.\d{2}\.\d{4}$/, /_migrate$/, /^TotpReset_/, /^Service-API-Test/,
  /Repoint_/, /^HostRetirement_/, /^NotifConsoleRemoved_/, /^__/,
];

const root = {
  // ---------------------------------------------------------------- tenancy & identity
  Tenants:                       { query: { IsRootTenant: true } },
  // The cloudadmin account and the template sign-in account (john.doe, clouduser) only.
  Users:                         { query: { $or: [{ 'Roles.default': 'cloudadmin' }, { Email: 'john.doe@yopmail.com' }] } },
  ProjectPeoples:                { query: { TenantId: ROOT_TENANT_ID } },   // trimmed to kept users by sanitize
  Roles:                         'all',
  Permissions:                   'all',
  IdentityConfigurations:        'all',
  AuthenticationConfigurations:  'all',
  IamConfigurations:             'all',
  CaptchaConfigurations:         'all',
  IdentityProviders:             { query: { Provider: { $regex: '^blocks-' } } },
  OidcClientRegistrations:       { query: { $or: [{ ClientName: { $regex: '^blocks ', $options: 'i' } }, { ClientName: 'Device flow root' }] } },
  ClientCredentials:             { query: { Name: { $in: ['root', 'uilm-seeder'] } } },
  JwtThirdPartyProviders:        'empty',
  ThirdPartyJWTClaims:           'all',
  SocialLoginCredentials:        'all',          // client secrets blanked + disabled by sanitize
  OIDCClientCredentials:         'empty',
  TenantCertificates:            'empty',        // jwt-cert.sh issues the root certificate per install
  TenantAssets:                  'empty',
  BlocksGuids:                   'empty',
  UserKeyMaps:                   'empty',
  UserTotpDetails:               'empty',
  UserStatus:                    'empty',
  BlocksUserPreferences:         'empty',
  SignupLinkConfigurations:      'empty',
  SignupLinks:                   'empty',
  MagicLinks:                    'empty',
  DeviceAuthorizationRequests:   'empty',
  ImpersonationSessions:         'empty',
  IdpSessions:                   'empty',
  IdpRefreshTokens:              'empty',
  IdpRevokedTokens:              'empty',
  IdpAuditLogs:                  'empty',
  IdentityEvents:                'empty',
  UserActivitys:                 'empty',
  UserAuthenticationTimelines:   'empty',
  UserTimelines:                 'empty',
  KeyTimelines:                  'empty',
  ResourceTimelines:             'empty',
  BlackListInformations:         'empty',

  // ---------------------------------------------------------------- platform configuration
  KeyValueStores:                { query: { Key: { $regex: '^(blocks-secret-|blocks-services$|project-access-catalog$|catalogue:|notification-config:|mfa-config$|actions$|my-secret-tags$)' } } },
  Secrets:                       { query: { SecretKey: { $regex: '^blocks-' } } },
  BlocksServicesHealthConfigurations: 'all',
  BlocksManagedServices:         { query: { Name: { $regex: '^blocks-' } } },
  MonitorConfigurations:         { query: { TenantId: ROOT_TENANT_ID } },
  LmtArchiveRestoreConfigurations: 'all',        // Api startup fails without it
  MailServerConfigurations:      'all',          // set per install by configure.js
  MailProviders:                 'all',
  MailTemplates:                 'all',
  EmailTemplates:                'all',
  HtmlTemplates:                 'all',
  MessageTemplates:              'all',
  HostingProviders:              'all',
  Regions:                       'all',
  MachineConfigs:                'all',
  PdfUtilityProfiles:            'all',
  ResourceLimits:                { query: { TenantId: ROOT_TENANT_ID } },
  PlanCatalogues:                'all',
  sb_Products:                   'all',
  ProductDetails:                'all',
  Sequence:                      'all',
  DataAccessPolicys:             'all',
  DataValidations:               'all',
  SchemaDefinitions:             'all',
  PublishedSchemaSnapshots:      'all',
  PublishedSchemaSnapshotChunks: 'all',
  PublishedEntityViews:          'all',
  DataServiceConfigurations:     { query: { TenantId: ROOT_TENANT_ID } },
  DataGatewayInstances:          { query: { TenantId: ROOT_TENANT_ID } },
  FileDirectories:               'all',
  KnowledgeBaseFolderConfigurations: 'all',

  // ---------------------------------------------------------------- localization
  BlocksLanguages:               { query: { TenantId: ROOT_TENANT_ID } },
  BlocksLanguageModules:         { query: { TenantId: ROOT_TENANT_ID } },
  BlocksLanguageKeys:            { query: { TenantId: ROOT_TENANT_ID } },
  BlocksGlossaries:              'empty',
  UilmFiles:                     'empty',
  UilmStoredFiles:               'empty',
  UilmExportedFiles:             'empty',
  UilmPublishCounters:           'empty',
  LanguageFileGenerationHistory: 'empty',

  // ---------------------------------------------------------------- AI / agents catalogue (keys blanked by sanitize)
  BlocksLLMModelProviders:       'all',
  BlocksLLMModelConfigs:         'all',
  BlocksCustomAiModels:          'empty',
  BlocksAICreditConfigs:         'all',
  BlocksClientConfigs:           'all',
  StudioAIPrompts:               'all',
  Agents:                        'empty',
  BlocksAgents:                  'empty',
  BlocksAgentTools:              'all',
  BlocksAgentOpenTools:          'all',
  BlocksPublishedAgents:         'empty',
  AgentWidgetConfigs:            'empty',
  BlocksPromptFolders:           'empty',
  BlocksKnowledgeBaseFolders:    'empty',
  BlocksAgentsKnowledgeBases:    'empty',
  Skills:                        'empty',
  SkillPacks:                    'empty',

  // ---------------------------------------------------------------- runtime / per-customer data: schema only
  ArchiveSummaries: 'empty', BatchJobs: 'empty', BlocksAgentConversations: 'empty', BlocksAgentToolsLogs: 'empty',
  BlocksBasicLLMConversations: 'empty', BlocksLLMConversations: 'empty', BlocksLmtConversations: 'empty',
  Channels: 'empty', CodeChannelBots: 'empty', ContentAuditLogs: 'empty', Conversations: 'empty',
  DmsArtifacts: 'empty', Employees: 'empty', Files: 'empty', FileVersions: 'empty', FunctionAuditEvents: 'empty',
  FunctionVersions: 'empty', Functions: 'empty', MailBoxEntitys: 'empty', MailOutboxMessages: 'empty',
  MigrationTrackers: 'empty', MonitorIncidents: 'empty', NotificationConnections: 'empty',
  ObjectAuditLogs: 'empty', ObjectItems: 'empty', OfflineNotifications: 'empty', Orders: 'empty',
  ProjectStatusTracers: 'empty', Proxies: 'empty', ProxyExecutions: 'empty', ProxyVersions: 'empty',
  RepoCustomDomains: 'empty', RepositoryTokens: 'empty', ScheduledJobIndex: 'empty', Schedules: 'empty',
  SchemaChangeLogs: 'empty', ShortUrls: 'empty', LinkBasedActions: 'empty', StudioApps: 'empty',
  StudioFeatures: 'empty', StudioFiles: 'empty', SubscriptionBackgroundWork: 'empty',
  SubscriptionSimulationRuns: 'empty', SubscriptionTenants: 'empty', SubscriptionQueueWorkers: 'empty',
  TaskComments: 'empty', W2Context: 'empty', Webhooks: 'empty', BlocksWebhooks: 'empty', Workflows: 'empty',
  AgentBatchDispatchIndex: 'empty', AgentCoordinationTenants: 'empty', AgentTenantCreditLedger: 'empty',
  AgentTenantCreditWallets: 'empty', AgentV2Store: 'empty', AgentWorkerSweepLeases: 'empty',
  AgentWorkerSweepTenants: 'empty', AgentsV2OutOfBandUsage: 'empty', AgentsV2SelfImprovementReviewState: 'empty',
  codeApps: 'empty', codeChatMessages: 'empty', codeExecutionEvents: 'empty', codeExecutionRuns: 'empty',
  codeFeatures: 'empty',
};

const configuration = {
  // BlocksConfiguration is the seed every NEW project is created from: keep its content,
  // drop the backups (SKIP_PATTERNS) and anything that is runtime data.
  KeyValueStores:   'all',
  Permissions:      'all',
  Roles:            'all',
  IdentityConfigurations: 'all',
  MailServerConfigurations: 'all',
  EmailTemplates:   'all',
};

const DEFAULT_ROOT = 'all';
const DEFAULT_CONFIGURATION = 'all';

function ruleFor(dbName, coll) {
  if (coll.startsWith('system.')) return { rule: 'skip', classified: true };
  if (SKIP_PATTERNS.some(re => re.test(coll))) return { rule: 'skip', classified: true };
  const table = dbName === 'BlocksRootDb' ? root : configuration;
  if (Object.prototype.hasOwnProperty.call(table, coll)) return { rule: table[coll], classified: true };
  return { rule: dbName === 'BlocksRootDb' ? DEFAULT_ROOT : DEFAULT_CONFIGURATION, classified: dbName !== 'BlocksRootDb' };
}

module.exports = { ROOT_TENANT_ID, ruleFor };
