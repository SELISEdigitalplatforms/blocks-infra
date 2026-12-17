// plan.js — read-only: list every collection of the source BlocksRootDb / BlocksConfiguration with
// the template rule that applies to it. Prints one TSV line per collection:
//   <db> \t <collection> \t <all|empty|query|skip> \t <query EJSON or -> \t <source count> \t <kept count> \t <classified 1|0>
// Run:  RULES_FILE=/abs/template-rules.js mongosh "$SOURCE_URI" --quiet --file plan.js
'use strict';
const { ruleFor } = require(process.env.RULES_FILE);
const DBS = (process.env.TEMPLATE_DBS || 'BlocksRootDb,BlocksConfiguration').split(',');

for (const dbName of DBS) {
  const d = db.getSiblingDB(dbName);
  const infos = d.getCollectionInfos({ type: 'collection' });
  for (const info of infos.sort((a, b) => a.name.localeCompare(b.name))) {
    const coll = info.name;
    const { rule, classified } = ruleFor(dbName, coll);
    const total = d.getCollection(coll).estimatedDocumentCount();
    let mode, q = '-', kept;
    if (rule === 'skip') { mode = 'skip'; kept = 0; }
    else if (rule === 'empty') { mode = 'empty'; kept = 0; }
    else if (rule === 'all') { mode = 'all'; kept = total; }
    else if (rule && rule.query) {
      mode = 'query';
      q = EJSON.stringify(rule.query, { relaxed: false });
      kept = d.getCollection(coll).countDocuments(rule.query);
    } else { throw new Error('bad rule for ' + dbName + '.' + coll); }
    // An unnamed collection that is empty at the source cannot leak anything: not worth a warning.
    print([dbName, coll, mode, q, total, kept, (classified || total === 0) ? 1 : 0].join('\t'));
  }
}
