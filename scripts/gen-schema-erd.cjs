#!/usr/bin/env node
'use strict';
/*
 * NETSA code-derived schema diagram generator.
 * Statically parses Mongoose models (no DB, no deps, no code execution) and
 * emits a Markdown page with Mermaid diagrams: a cross-service service map
 * plus one erDiagram per service. Dedupes User/Organizer stubs.
 */
const fs = require('fs');
const path = require('path');

// Portable within the repo: everything resolves relative to this script's location.
// Expected location: netsa-backend/scripts/gen-schema-erd.cjs
//   • scans   netsa-backend/<svc>-service/src/models
//   • writes  DOCS/02-engineering/data-models/NETSA_Data_Model_Diagram.md
// Override the output path with:  node scripts/gen-schema-erd.cjs [outPath]
const BE = path.resolve(__dirname, '..');
const SERVICES = ['users', 'gigs', 'events', 'media', 'payment', 'support'];
const DOCS_DEFAULT = path.resolve(__dirname, '../../DOCS/02-engineering/data-models/NETSA_Data_Model_Diagram.md');
const OUT = process.argv[2]
  ? path.resolve(process.argv[2])
  : (fs.existsSync(path.dirname(DOCS_DEFAULT)) ? DOCS_DEFAULT : path.join(__dirname, 'NETSA_Data_Model_Diagram.md'));

const warnings = [];

/* ---------------- file discovery ---------------- */
function listModelFiles(service) {
  const files = [];
  const dir = path.join(BE, `${service}-service`, 'src', 'models');
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.ts') && f.toLowerCase() !== 'index.ts') files.push(path.join(dir, f));
    }
  } catch (e) { warnings.push(`no models dir for ${service}-service`); }
  if (service === 'users') {
    const authDir = path.join(BE, 'users-service', 'src', 'modules', 'auth', 'models');
    try {
      for (const f of fs.readdirSync(authDir)) if (f.endsWith('.ts')) files.push(path.join(authDir, f));
    } catch (e) {}
  }
  return files;
}

/* ---------------- lexical helpers ---------------- */
function stripComments(s) {
  let out = '', i = 0, inStr = null;
  while (i < s.length) {
    const c = s[i], d = s[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') { out += (s[i + 1] || ''); i += 2; continue; }
      if (c === inStr) inStr = null;
      i++; continue;
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; out += c; i++; continue; }
    if (c === '/' && d === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++; i += 2; continue; }
    out += c; i++;
  }
  return out;
}

// returns index of the delimiter that closes the one at openIdx
function matchDelim(str, openIdx) {
  let depth = 0, inStr = null;
  for (let i = openIdx; i < str.length; i++) {
    const c = str[i];
    if (inStr) { if (c === '\\') { i++; continue; } if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function findValueEnd(body, start) {
  let depth = 0, inStr = null;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (inStr) { if (c === '\\') { i++; continue; } if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') depth--;
    else if (c === ',' && depth === 0) return i;
  }
  return body.length;
}

/* ---------------- field parsing ---------------- */
function parseFields(body) {
  const fields = [];
  let i = 0, depth = 0, inStr = null;
  while (i < body.length) {
    const c = body[i];
    if (inStr) { if (c === '\\') { i += 2; continue; } if (c === inStr) inStr = null; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { inStr = c; i++; continue; }
    if (c === '{' || c === '[' || c === '(') { depth++; i++; continue; }
    if (c === '}' || c === ']' || c === ')') { depth--; i++; continue; }
    if (depth === 0) {
      const km = body.slice(i).match(/^\s*([A-Za-z_$][\w$]*)\s*:/);
      if (km) {
        const name = km[1];
        const valStart = i + km[0].length;
        const valEnd = findValueEnd(body, valStart);
        fields.push(enrichField(name, body.slice(valStart, valEnd).trim()));
        i = valEnd + 1;
        continue;
      }
    }
    i++;
  }
  return fields;
}

function primType(s) {
  if (/Schema\.Types\.ObjectId|Types\.ObjectId|\bObjectId\b/.test(s)) return 'ObjectId';
  if (/Schema\.Types\.Mixed|\bMixed\b/.test(s)) return 'Mixed';
  if (/\bString\b/.test(s)) return 'string';
  if (/\bNumber\b/.test(s)) return 'number';
  if (/\bBoolean\b/.test(s)) return 'boolean';
  if (/\bDate\b/.test(s)) return 'date';
  if (/\bBuffer\b/.test(s)) return 'buffer';
  if (/[A-Z][\w]*Schema\b/.test(s)) return 'object';
  return 'mixed';
}

function enrichField(name, raw) {
  const ref = (raw.match(/\bref:\s*['"]([A-Za-z0-9_]+)['"]/) || [])[1] || null;
  let isArray = false, type;
  if (raw[0] === '[') {
    isArray = true;
    type = /^\[\s*\{/.test(raw) ? 'object' : primType(raw);
  } else if (raw[0] === '{') {
    const firstKey = (raw.slice(1).match(/^\s*([A-Za-z_$][\w$]*)\s*:/) || [])[1];
    const after = raw.match(/^\{\s*type:\s*(.)/);
    // a real field-options descriptor: { type: <Type>, ... }. If `type`'s value is itself
    // an object ({), it's a nested sub-doc whose first field happens to be named `type`.
    if (firstKey === 'type' && after && after[1] !== '{') {
      if (after[1] === '[') { isArray = true; type = /^\{\s*type:\s*\[\s*\{/.test(raw) ? 'object' : primType(raw); }
      else { type = primType(raw); }
    } else { type = 'object'; } // nested sub-document
  } else {
    type = primType(raw);
  }
  return { name, type, ref, isArray };
}

/* ---------------- model parsing ---------------- */
function parseModel(file, service) {
  const src = stripComments(fs.readFileSync(file, 'utf8'));
  const m = src.match(/mongoose\.model\s*(?:<[^>]*>)?\(\s*['"]([A-Za-z0-9_]+)['"]\s*,\s*([A-Za-z0-9_$]+)\s*\)/);
  let collection, schemaVar = null;
  if (m) { collection = m[1]; schemaVar = m[2]; }
  else {
    collection = path.basename(file).replace(/\.ts$/, '').replace(/\.model$/, '');
    collection = collection.charAt(0).toUpperCase() + collection.slice(1);
    warnings.push(`${service}: no mongoose.model() in ${path.basename(file)} -> name guessed '${collection}'`);
  }
  let body = null;
  if (schemaVar) {
    const re = new RegExp(`(?:const|let|var)\\s+${schemaVar}\\b[^=]*=\\s*new\\s+(?:mongoose\\.)?Schema\\s*(?:<[^>]*>)?\\s*\\(`);
    const mm = re.exec(src);
    if (mm) {
      const braceIdx = src.indexOf('{', mm.index + mm[0].length);
      if (braceIdx !== -1) { const end = matchDelim(src, braceIdx); if (end !== -1) body = src.slice(braceIdx + 1, end); }
    }
  }
  if (body == null) {
    const idx = src.search(/new\s+(?:mongoose\.)?Schema\s*(?:<[^>]*>)?\s*\(/);
    if (idx !== -1) { const braceIdx = src.indexOf('{', idx); if (braceIdx !== -1) { const end = matchDelim(src, braceIdx); if (end !== -1) body = src.slice(braceIdx + 1, end); } }
  }
  if (body == null) warnings.push(`${service}: could not locate schema body in ${path.basename(file)}`);
  const fields = body ? parseFields(body) : [];
  if (body && fields.length === 0) warnings.push(`${service}: 0 fields parsed in ${path.basename(file)}`);
  // whole-file ref capture — picks up refs declared inside sub-schemas (e.g. dispute.openedBy)
  const allRefs = [];
  { const rre = /([A-Za-z_$][\w$]*)\s*:\s*(?:\{[^{}]*|\[\s*\{[^{}]*)ref:\s*['"]([A-Za-z0-9_]+)['"]/g; let r; while ((r = rre.exec(src))) if (r[1] !== 'type') allRefs.push({ field: r[1], ref: r[2] }); }
  return { collection, service, file: path.basename(file), fields, allRefs };
}

/* ---------------- edges ---------------- */
function buildEdges(models, nameSet) {
  const raw = [];
  for (const mdl of models) {
    for (const f of mdl.fields) {
      let target = null, kind = null;
      if (f.ref && nameSet.has(f.ref)) { target = f.ref; kind = 'ref'; }
      else if (f.type === 'ObjectId' && /Ids?$/.test(f.name)) {
        const base = f.name.replace(/Ids?$/, '').toLowerCase();
        let best = null;
        for (const e of nameSet) { const el = e.toLowerCase(); if (base.endsWith(el) && (!best || el.length > best.length)) best = e; }
        if (best) { target = best; kind = 'convention'; }
      }
      if (target && target !== mdl.collection) raw.push({ from: mdl.collection, to: target, field: f.name, kind, array: f.isArray });
    }
  }
  for (const mdl of models) {
    for (const r of (mdl.allRefs || [])) {
      if (nameSet.has(r.ref) && r.ref !== mdl.collection) raw.push({ from: mdl.collection, to: r.ref, field: r.field, kind: 'ref', array: false });
    }
  }
  const map = new Map();
  for (const e of raw) {
    const k = `${e.from}|${e.to}|${e.field}`;
    const ex = map.get(k);
    if (!ex || (ex.kind === 'convention' && e.kind === 'ref')) map.set(k, e);
  }
  return [...map.values()];
}

/* ---------------- emit ---------------- */
function safeType(f) { return f.type + (f.isArray ? '_arr' : ''); }
function attrComment(f, crossRefTargets) {
  const bits = [];
  if (f.isArray) bits.push('[]');
  if (f.ref) bits.push('FK ' + f.ref);
  else if (crossRefTargets[f.name]) bits.push('FK ' + crossRefTargets[f.name]);
  return bits.length ? ` "${bits.join(' ')}"` : '';
}

function main() {
  const all = [];
  for (const s of SERVICES) for (const file of listModelFiles(s)) {
    try { all.push(parseModel(file, s)); } catch (e) { warnings.push(`${s}: parse error ${path.basename(file)}: ${e.message}`); }
  }

  // dedupe by collection name -> keep the richest (most fields) as canonical
  const groups = {};
  for (const mdl of all) (groups[mdl.collection] = groups[mdl.collection] || []).push(mdl);
  const canonical = [];
  const mirrors = {};
  for (const name of Object.keys(groups)) {
    const arr = groups[name].sort((a, b) => b.fields.length - a.fields.length);
    canonical.push(arr[0]);
    if (arr.length > 1) mirrors[name] = arr.slice(1).map(x => x.service);
  }
  const nameSet = new Set(canonical.map(m => m.collection));
  const edges = buildEdges(canonical, nameSet);
  const svcOf = {}; canonical.forEach(m => { svcOf[m.collection] = m.service; });
  const nodeId = {}; canonical.forEach(m => { nodeId[m.collection] = `${m.service}_${m.collection}`; });

  const crossEdges = edges.filter(e => svcOf[e.from] !== svcOf[e.to]);
  const intraEdges = edges.filter(e => svcOf[e.from] === svcOf[e.to]);

  const byService = {};
  for (const s of SERVICES) byService[s] = canonical.filter(m => m.service === s).sort((a, b) => a.collection.localeCompare(b.collection));

  /* ----- build markdown ----- */
  const L = [];
  const today = new Date().toISOString().slice(0, 10);
  L.push('# NETSA — Data Model (code-derived)');
  L.push('');
  L.push(`> Generated ${today} from the Mongoose models in \`netsa-backend\` (branch \`main\`). The **schema definitions are the source of truth** — this reflects what the code is programmed to store, not live data. Regenerate after schema changes.`);
  L.push('');
  L.push(`**Scope:** ${SERVICES.length} backend microservices (\`netsa-admin\` excluded). \`User\` and \`Organizer\` are shown once (canonical, richest definition) and mirrored read-only elsewhere.`);
  L.push('');

  // summary table
  L.push('## Summary');
  L.push('');
  L.push('| Service | Collections | Models |');
  L.push('|---|---|---|');
  for (const s of SERVICES) {
    const names = byService[s].map(m => m.collection).join(', ');
    L.push(`| \`${s}-service\` | ${byService[s].length} | ${names || '—'} |`);
  }
  L.push(`| **Total** | **${canonical.length}** | ${edges.length} relationships (${crossEdges.length} cross-service) |`);
  L.push('');
  const mirrorNote = Object.entries(mirrors).map(([n, svcs]) => `\`${n}\` (mirrored in ${svcs.map(s => s + '-service').join(', ')})`).join('; ');
  if (mirrorNote) { L.push(`**Deduped stubs:** ${mirrorNote}.`); L.push(''); }

  // service map
  L.push('## Service map — cross-service references');
  L.push('');
  L.push('Each box is a microservice; arrows are references that cross a service boundary — the links no live-data sampler can see. Only collections that participate in a cross-service reference are shown here; full field lists are in the per-service sections below. Edges are labelled by the field. Solid arrows are formal Mongoose `ref`s; dashed arrows (when present) are ObjectId ids linked by field-name convention.');
  L.push('');
  const partic = new Set();
  crossEdges.forEach(e => { partic.add(e.from); partic.add(e.to); });
  L.push('```mermaid');
  L.push('flowchart LR');
  for (const s of SERVICES) {
    const nodes = byService[s].filter(m => partic.has(m.collection));
    if (!nodes.length) continue;
    L.push(`  subgraph ${s}["${s}-service"]`);
    for (const m of nodes) L.push(`    ${nodeId[m.collection]}["${m.collection}"]`);
    L.push('  end');
  }
  for (const e of crossEdges) {
    const arrow = e.kind === 'convention' ? '-.->' : '-->';
    L.push(`  ${nodeId[e.from]} ${arrow}|${e.field}| ${nodeId[e.to]}`);
  }
  L.push('```');
  L.push('');

  // per-service er diagrams
  L.push('## Per-service schemas');
  L.push('');
  L.push('Attributes are the schema\'s **top-level** fields — nested sub-documents collapse to `object`. Mongoose `timestamps: true` auto-adds `createdAt`/`updatedAt`, which are not listed unless a model declares them. `FK` marks a reference; self-references (e.g. `GigComment.parentId`) are shown as `FK`, not drawn as lines. Relationship lines are intra-service only; cross-service links are in the service map above.');
  L.push('');
  for (const s of SERVICES) {
    if (!byService[s].length) continue;
    L.push(`### \`${s}-service\``);
    L.push('');
    L.push('```mermaid');
    L.push('erDiagram');
    // crossRef map for comment annotation: field -> target (convention/ref) for this model
    for (const m of byService[s]) {
      const crmap = {};
      for (const e of edges) if (e.from === m.collection) crmap[e.field] = e.to;
      L.push(`  ${m.collection} {`);
      for (const f of m.fields) L.push(`    ${safeType(f)} ${f.name}${attrComment(f, crmap)}`);
      L.push('  }');
    }
    for (const e of intraEdges.filter(e => svcOf[e.from] === s)) {
      const card = e.array ? '}o--o{' : '}o--||';
      L.push(`  ${e.from} ${card} ${e.to} : "${e.field}"`);
    }
    L.push('```');
    L.push('');
  }

  // cross-service table
  L.push('## Cross-service references');
  L.push('');
  L.push('| From (service) | Field | → To | Kind |');
  L.push('|---|---|---|---|');
  for (const e of crossEdges.sort((a, b) => (svcOf[a.from] + a.from).localeCompare(svcOf[b.from] + b.from))) {
    L.push(`| \`${svcOf[e.from]}\` · ${e.from} | ${e.field}${e.array ? '[]' : ''} | ${e.to} \`${svcOf[e.to]}\` | ${e.kind} |`);
  }
  L.push('');

  // mirrored-model divergence (stub copies vs canonical)
  const divRows = [];
  for (const name of Object.keys(groups)) {
    const arr = groups[name].slice().sort((a, b) => b.fields.length - a.fields.length);
    if (arr.length < 2) continue;
    const canon = arr[0], cmap = {};
    canon.fields.forEach(f => { cmap[f.name] = f; });
    for (const stub of arr.slice(1)) {
      const extra = stub.fields.filter(f => !cmap[f.name]).map(f => '`' + f.name + '`');
      const mism = stub.fields.filter(f => cmap[f.name] && cmap[f.name].type !== f.type).map(f => `\`${f.name}\` (${canon.service}: ${cmap[f.name].type} vs ${stub.service}: ${f.type})`);
      if (extra.length || mism.length) divRows.push(`| \`${name}\` | ${stub.service}-service | ${extra.join(', ') || '—'} | ${mism.join('; ') || '—'} |`);
    }
  }
  if (divRows.length) {
    L.push('## Mirrored-model divergence');
    L.push('');
    L.push('Where `User`/`Organizer` are redefined as read-only stubs in another service, the stub carries fields or types that differ from the canonical definition — stale copies worth reconciling.');
    L.push('');
    L.push('| Collection | Stub in | Fields only in stub | Type mismatches |');
    L.push('|---|---|---|---|');
    divRows.forEach(r => L.push(r));
    L.push('');
  }

  fs.writeFileSync(OUT, L.join('\n'));

  // ---- Azimutt AML relations (overlay onto the live-sampled MongoDB project) ----
  const COLL_OVERRIDE = { Organizer: 'organizers' }; // explicit { collection } option in the models
  const plural = (w) => /s$/i.test(w) ? w
    : /[^aeiou]y$/i.test(w) ? w.replace(/y$/i, 'ies')
    : /(x|z|ch|sh|ss)$/i.test(w) ? w + 'es'
    : w + 's';
  const collName = {}, canonById = {};
  canonical.forEach(m => { collName[m.collection] = (COLL_OVERRIDE[m.collection] || plural(m.collection)).toLowerCase(); canonById[m.collection] = m; });
  const amlTop = [], amlNested = [];
  for (const e of edges) {
    const line = `rel ${collName[e.from]}(${e.field}) ${e.array ? '<>' : '->'} ${collName[e.to]}(_id)`;
    const sf = (canonById[e.from].fields || []).find(f => f.name === e.field);
    if (sf && sf.type === 'ObjectId') amlTop.push({ svc: svcOf[e.from], line });
    else amlNested.push(`# ${line}   # nested/array ref — confirm the document path (e.g. parent.child) first`);
  }
  amlTop.sort((a, b) => (a.svc + a.line).localeCompare(b.svc + b.line));
  const A = [
    '# NETSA — Azimutt relations (code-derived from Mongoose `ref:` declarations)',
    '# HOW TO USE: in your Azimutt MongoDB project, AFTER it has sampled the `test` database,',
    '# open the AML editor and paste this below the generated source. It draws the references a',
    '# document database cannot show on its own.',
    '#',
    '# Entity names = Mongoose DEFAULT collection names (lowercased + pluralized). If a relation',
    '# does not attach, your sampled entities are namespaced under the database: find/replace to',
    '# prefix every name with `test.` (e.g. `rel test.gigs(organizerId) -> test.users(_id)`).',
    '# `->` many-to-one · `<>` array/many-to-many · target key is Mongo `_id`.',
    `# ${amlTop.length} relations below; ${amlNested.length} nested refs commented at the end.`,
    '',
  ];
  let curSvc = null;
  for (const r of amlTop) { if (r.svc !== curSvc) { curSvc = r.svc; A.push(`# ── ${curSvc}-service ──`); } A.push(r.line); }
  if (amlNested.length) { A.push(''); A.push('# ── nested / sub-document references (review the path, then uncomment) ──'); amlNested.forEach(l => A.push(l)); }
  const AML_OUT = path.join(path.dirname(OUT), 'NETSA_Azimutt_Relations.aml');
  fs.writeFileSync(AML_OUT, A.join('\n') + '\n');
  console.log(`wrote AML: ${AML_OUT}  (${amlTop.length} relations, ${amlNested.length} nested-commented)`);

  // console summary
  console.log(`collections (canonical): ${canonical.length}`);
  console.log(`relationships: ${edges.length} (cross-service ${crossEdges.length}, intra ${intraEdges.length})`);
  console.log('per service:', SERVICES.map(s => `${s}:${byService[s].length}`).join('  '));
  console.log(`deduped: ${Object.keys(mirrors).length ? Object.keys(mirrors).join(', ') : 'none'}`);
  console.log(`wrote: ${OUT}`);
  if (warnings.length) { console.log('\nWARNINGS:'); warnings.forEach(w => console.log('  - ' + w)); }
}
main();
