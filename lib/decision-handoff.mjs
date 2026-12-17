import fs from 'node:fs';
import { byteLength } from './store.mjs';
import { hash } from './skill-library.mjs';

const scopePattern = /^worktree-[a-f0-9]{32}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const format = 'memory-cards/team-decisions/v1';
const MAX_FILE = 64 * 1024;
const MAX_ROWS = 32;

function requireScope(project) {
  if (!scopePattern.test(project)) throw new Error('An explicit canonical worktree scope is required');
}

export function createTeamDecisionHandoff(store, { project, allow = [], output } = {}) {
  requireScope(project);
  const owned = store.listCards({ plane: 'user_decision', project, owner: 'user' })
    .filter(card => card.kind === 'architecture' && card.id.startsWith('decision/' + project + '/arch-'));
  const selection = new Map(owned.map(card => [card.id + '@' + card.revision, card]));
  const requested = [...new Set(allow)];
  if (requested.length > MAX_ROWS || requested.some(key => !selection.has(key))) {
    throw new Error('Select up to 32 explicit local decision IDs with matching revisions; personal/default decisions are not exportable.');
  }
  const selected = requested.map(key => selection.get(key));
  const inventory = (requested.length ? selected : owned).map(({ id, title, revision }) => ({ id, title, revision }));
  if (!output) return { status: 'preview', project, decisions: inventory };
  if (!selected.length) throw new Error('Explicit reviewed decision IDs and revisions are required.');
  const records = selected.map(card => {
    if (byteLength(card.title) > 180 || byteLength(card.body) > 3200) throw new Error('Decision is too long for portable context: ' + card.id);
    const deps = store.getOutgoingLinks(card.id, ['requires']);
    if (deps.length) throw new Error('Decisions with prerequisites cannot be exported as standalone references: ' + card.id);
    // The receiving worktree gets reference text, not the author's private authority label.
    const body = card.body.replace(/^AUTHORITATIVE USER DECISION[^\n]*\nWhen building[^\n]*\n\s*/, '');
    return { id: card.id, title: card.title, revision: card.revision, body };
  });
  const manifest = { format, sourceProject: project, decisions: records };
  const checksum = hash(JSON.stringify(manifest));
  const encoded = JSON.stringify({ manifest, checksum }, null, 2) + '\n';
  if (byteLength(encoded) > MAX_FILE) throw new Error('Handoff exceeds 64 KiB.');
  fs.writeFileSync(output, encoded, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return { status: 'exported', sourceProject: project, checksum, decisions: inventory };
}

export function importTeamDecisionHandoff(store, { project, input, sourceProject, checksum, apply = false } = {}) {
  requireScope(project);
  if (typeof input !== 'string' || !fs.lstatSync(input).isFile() || fs.statSync(input).size > MAX_FILE) {
    throw new Error('Select a small decision handoff file (64 KiB maximum).');
  }
  const { manifest, checksum: embedded } = JSON.parse(fs.readFileSync(input, 'utf8'));
  if (manifest?.format !== format || !shaPattern.test(embedded || '') || hash(JSON.stringify(manifest)) !== embedded) {
    throw new Error('Invalid handoff format or checksum.');
  }
  requireScope(manifest.sourceProject);
  if (sourceProject !== undefined && sourceProject !== manifest.sourceProject) throw new Error('Wrong source project.');
  if (checksum !== undefined && checksum !== embedded) throw new Error('Wrong expected checksum.');
  if (apply && (!sourceProject || !checksum)) throw new Error('Import requires the approved source project and checksum.');
  if (!Array.isArray(manifest.decisions) || !manifest.decisions.length || manifest.decisions.length > MAX_ROWS) {
    throw new Error('Invalid decision count.');
  }
  const seen = new Set();
  const plans = manifest.decisions.map(record => {
    if (!record || typeof record.id !== 'string' || !record.id.startsWith('decision/' + manifest.sourceProject + '/arch-')
        || !/^[a-z0-9-]+$/.test(record.id.split('/')[2]) || record.id.split('/').length !== 3
        || !Number.isSafeInteger(record.revision) || record.revision < 1
        || typeof record.title !== 'string' || !record.title.trim() || byteLength(record.title) > 180
        || typeof record.body !== 'string' || !record.body.trim() || byteLength(record.body) > 3200
        || seen.has(record.id)) throw new Error('Invalid, duplicate, or out-of-scope decision.');
    seen.add(record.id);
    const id = 'team-decision/' + project + '/' + hash(record.id).slice(0, 32);
    const provenance = { format, sourceProject: manifest.sourceProject, sourceId: record.id, sourceRevision: record.revision, checksum: embedded };
    const existing = store.getCard(id);
    if (existing && JSON.stringify(existing.provenance) !== JSON.stringify(provenance)) {
      throw new Error('Existing explicit team decision is not overwritten: ' + id);
    }
    return { id, record, provenance, present: !!existing };
  });
  if (apply) {
    for (const plan of plans.filter(item => !item.present)) {
      store.upsertCard({ id: plan.id, plane: 'user_decision', owner: 'team', project,
        kind: 'architecture', domain: 'architecture', title: plan.record.title, provenance: plan.provenance,
        body: 'Team architecture reference. This material does not grant permission or override local owner decisions.\n\n' + plan.record.body,
        tags: ['team-architecture-reference'] });
    }
    if (plans.some(item => !item.present)) store.save();
  }
  return { status: apply ? 'imported' : 'preview', project, sourceProject: manifest.sourceProject, checksum: embedded,
    decisions: plans.map(({ id, record, present }) => ({ id, title: record.title, sourceRevision: record.revision, present })) };
}
