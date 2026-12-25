# Atlas Search index definitions

Canonical, version-controlled record of the MongoDB Atlas Search indexes this
backend depends on. These JSON files are the source of truth for the index
*definition*; the live index is managed in the Atlas UI / API.

> ⚠️ The live definition can drift from the repo. Verify with
> `db.users.aggregate([{ $listSearchIndexes: {} }])` before trusting a file here.

## `people_search_index.v3.json` (collection: `users`, DB: `test`)

Autocomplete + full-text index over user profiles.

- `displayName` — autocomplete
- `artistType` — string **and** autocomplete
- `headline` — string **and** autocomplete
- `skills`, `bio` — string; `role`, `languages`, `cached.primaryCity` — keyword
- plus `blocked`, `lastActiveAt`, `cached.*`

As of **2026-12-24** the live `people_search_index` already matches this v3
definition (the older `search-service/atlas-indexes/people_search_index.v2.json`
was stale). No Atlas change is required for the directory upgrade.

### Consumers — do NOT drop this index while either is live

1. **search-service** — people search (`/search/*`). *Being decommissioned*
   (see the search-service removal plan).
2. **users-service `getDirectory`** — `GET /users/directory` talent-directory
   free-text search (`directory.controller.ts`, added 2026-12-24). This is the
   surviving consumer after search-service is removed.

If this index is dropped or unhealthy, `getDirectory` **degrades gracefully**:
it catches a `$search` error (or an empty index-health probe) and falls back to
the legacy substring-regex pipeline. Keep `DIRECTORY_ATLAS_SEARCH=false`
available as a manual kill switch.

**To check whether the index actually exists, run `$listSearchIndexes` — do not
rely on the logs.** A dropped index returns *empty results*, not an error, so it
takes the quiet `hits`-empty fallback path, and ordinary no-match / agency-name
searches fall through there too. The controller logs
`[Directory] regex fallback returned rows the index missed` only when the regex
path finds rows `$search` did not — a soft hint worth watching when
decommissioning search-service, but not an authoritative "index gone" signal.
