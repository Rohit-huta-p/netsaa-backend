// One-time data fix: artist types that sign-up saved as ids (`dancer`) become the labels
// every other screen saves (`Dancer`). Run from users-service so .env supplies MONGO_URI.
//
//   node scripts/normalize-artist-type.js           lists what would change, writes nothing
//   node scripts/normalize-artist-type.js --apply   changes it, after saving the old values
require('dotenv').config({ quiet: true });
const fs = require('fs');
const { MongoClient } = require('mongoose').mongo;

// ids -> labels, as in the app's ARTIST_TYPES (src/constants/registration.ts)
const LABELS = new Map(Object.entries({
  dancer: 'Dancer', singer: 'Singer', musician: 'Musician', dj: 'DJ', actor: 'Actor',
  anchor: 'Anchor / MC', folk: 'Folk Artist', visual: 'Visual Artist', other: 'Other',
}));
const label = (v) => LABELS.get(v) ?? v;

(async () => {
  const apply = process.argv.includes('--apply');
  const client = await MongoClient.connect(process.env.MONGO_URI);
  // Raw driver on purpose: updatedAt stays as it is, so Find talent keeps its order.
  const users = client.db().collection('users');
  const rows = await users.find({ artistType: { $in: [...LABELS.keys()] } }, { projection: { artistType: 1 } }).toArray();

  const counts = new Map();
  for (const row of rows) for (const v of [].concat(row.artistType)) if (LABELS.has(v)) counts.set(v, (counts.get(v) ?? 0) + 1);
  console.log(`database "${client.db().databaseName}": ${rows.length} users to update${apply ? '' : ' (dry run, nothing written)'}`);
  for (const [id, n] of counts) console.log(`  ${n}  ${id} -> ${label(id)}`);

  if (apply && rows.length) {
    const undo = `artist-type-undo-${Date.now()}.json`;
    fs.writeFileSync(undo, JSON.stringify(rows.map((r) => ({ _id: String(r._id), artistType: r.artistType }))));
    let updated = 0;
    for (const { _id, artistType } of rows) {
      // Matching the old value too leaves alone a profile edited since it was read.
      const next = Array.isArray(artistType) ? artistType.map(label) : label(artistType);
      updated += (await users.updateOne({ _id, artistType }, { $set: { artistType: next } })).modifiedCount;
    }
    console.log(`updated ${updated}; old values saved in ${undo}`);
  }
  await client.close();
})().catch((e) => { console.error(String(e.message).replace(/mongodb(\+srv)?:\/\/\S+/g, '<uri>')); process.exit(1); });
