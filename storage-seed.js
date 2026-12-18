// storage-seed.js — after `blocks deploy` has configured storage through the OS API, copy the
// root tenant's Default storage configuration into the project seed (BlocksConfiguration), so
// every NEW project starts with working storage. Idempotent.
//
//   docker exec mongodb mongosh --quiet "mongodb://<user>:<pass>@localhost:27017/BlocksRootDb?authSource=admin" /tmp/storage-seed.js
'use strict';

const root = db.getSiblingDB('BlocksRootDb');
const conf = db.getSiblingDB('BlocksConfiguration');
const now  = new Date();

//    BlocksRootDb        storage-config:Default = root tenant's storage (set through the OS API)
//    BlocksConfiguration storage-config:Default = template copied into every NEW project
//    No API writes the seed row. Seed rows reference secrets owned by the root tenant
//    (StorageConfigScope.ForSeed), so the seed row may point at the root row's secret ids.
// Blocks reads KeyValueStores with a typed entity whose _id (ItemId) is a STRING. A row created by an upsert
// without an _id gets an ObjectId, and every typed read of it then fails ("Cannot deserialize a 'String'
// from BsonType 'ObjectId'"): project creation stops copying its default configuration. So new rows get a
// GUID string _id, and rows left with an ObjectId by an earlier version of this script are re-keyed.
const newId = () => UUID().toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
for (const d of [root, conf]) {
  d.KeyValueStores.find({ _id: { $type: 'objectId' } }).forEach(doc => {
    const old = doc._id;
    doc._id = newId();
    d.KeyValueStores.deleteOne({ _id: old });   // first: the Key index may be unique
    d.KeyValueStores.insertOne(doc);
    print('storage seed: ' + d.getName() + '.KeyValueStores ' + doc.Key + ': ObjectId _id replaced by ' + doc._id);
  });
}

{
  const KEY = 'storage-config:Default';
  const src = root.KeyValueStores.findOne({ Key: KEY });
  const dst = conf.KeyValueStores.findOne({ Key: KEY });
  const v = src && src.Value;
  if (!v || !v.StorageStrategy) {
    print('storage seed: root Default storage not configured yet (' + (v ? v.StorageStrategy : 'missing') + ') — skipped');
  } else {
    const mirrored = Object.assign({}, v, {
      ItemId: (dst && dst.Value && dst.Value.ItemId) || v.ItemId,
      LastUpdatedDate: now,
    });
    const same = dst && JSON.stringify(Object.assign({}, dst.Value, { LastUpdatedDate: null })) ===
                        JSON.stringify(Object.assign({}, mirrored, { LastUpdatedDate: null }));
    if (same) {
      print('storage seed: BlocksConfiguration Default already mirrors root');
    } else {
      conf.KeyValueStores.updateOne({ Key: KEY },
        { $set: { Value: mirrored, LastUpdatedDate: now },
          $setOnInsert: { _id: newId(), Key: KEY, CreatedDate: now, CreatedBy: 'blocks-selfhost', OrganizationId: 'default', Tags: [] } },
        { upsert: true });
      // The legacy document would otherwise still describe the old Azure config.
      const legacy = conf.StorageConfigurations.deleteMany({ Name: 'Default' });
      print('storage seed: BlocksConfiguration Default <- root (' + v.StorageStrategy + '); legacy docs removed: ' + legacy.deletedCount);
    }
  }
}
print('=== storage-seed.js complete ===');
