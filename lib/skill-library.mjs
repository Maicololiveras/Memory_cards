import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseSkillMarkdown, chunkMarkdownByH2 } from './skill-indexer.mjs';
import { byteLength, slugify } from './store.mjs';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const canonical = value => fs.realpathSync.native(path.resolve(value));
export const projectIdentity = root => 'worktree-' + hash(canonical(root)).slice(0, 32);

function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export function resolvedInventory(skills) {
  const seen = new Set();
  return (skills || []).flatMap(skill => {
    if (!skill || typeof skill.name !== 'string' || typeof skill.filePath !== 'string'
        || !path.isAbsolute(skill.filePath) || path.basename(skill.filePath).toLowerCase() !== 'skill.md') return [];
    const filePath = path.resolve(skill.filePath);
    if (seen.has(filePath)) return [];
    seen.add(filePath);
    return [{ name: skill.name, filePath, description: skill.description || '',
      source: String(skill.sourceInfo?.origin || 'host'), scope: String(skill.sourceInfo?.scope || 'host'),
      protected: skill.disableModelInvocation === true || /^(?:memory-cards$|sdd-|_shared$|(?:gentle-ai-)?skill-registry$)/i.test(skill.name) }];
  });
}

// This command intentionally scans only direct children of explicitly chosen directories.
export function directoryInventory(roots) {
  return resolvedInventory(roots.flatMap(root => {
    const source = canonical(root);
    const direct = path.join(source, 'SKILL.md');
    const files = fs.existsSync(direct) ? [direct] : fs.readdirSync(source, { withFileTypes: true })
      .filter(item => item.isDirectory() && !item.name.startsWith('.'))
      .map(item => path.join(source, item.name, 'SKILL.md'))
      .filter(file => fs.existsSync(file));
    return files.filter(file => fs.lstatSync(file).isFile()).map(filePath => {
      const meta = parseSkillMarkdown(fs.readFileSync(filePath, 'utf8')).frontmatter;
      return { name: meta.name || path.basename(path.dirname(filePath)), filePath, description: meta.description,
        sourceInfo: { origin: 'explicit-directory', scope: 'user' } };
    });
  }));
}

function fingerprint(root) {
  const files = new Map();
  let entries = 0;
  let bytes = 0;
  function walk(dir, prefix = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++entries > 2048) throw new Error('Skill snapshot exceeds 2048 entries');
      const rel = prefix + entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
        throw new Error('Unsupported skill asset: ' + rel);
      }
      if (entry.isDirectory()) {
        files.set(rel + '/', 'directory');
        walk(full, rel + '/');
      } else {
        bytes += fs.statSync(full).size;
        if (bytes > 32 * 1024 * 1024) throw new Error('Skill snapshot exceeds 32 MiB');
        files.set(rel, hash(fs.readFileSync(full)));
      }
    }
  }
  walk(root);
  return hash(JSON.stringify([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

function vaultDir(store) {
  const dir = path.join(store.homeDir, 'verified-vault');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Vault must not be a symlink');
  return canonical(dir);
}

function ensureSnapshot(root, destination, digest) {
  if (fs.existsSync(destination)) {
    if (!fs.lstatSync(destination).isDirectory() || fingerprint(destination) !== digest) throw new Error('Existing snapshot integrity mismatch');
    return;
  }
  const temp = path.join(path.dirname(destination), '.tmp-' + randomUUID());
  try {
    fs.cpSync(root, temp, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
    if (fingerprint(temp) !== digest) throw new Error('Source changed while snapshot was copied');
    fs.renameSync(temp, destination);
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
}

export function importApprovedSkills(store, project, inventory, { allow = [], apply = false } = {}) {
  if (!/^worktree-[a-f0-9]{32}$/.test(project)) throw new Error('Explicit project identity is required');
  const requested = new Set(allow);
  const plan = inventory.map(item => {
    const id = 'skill/' + slugify(item.name).slice(0, 50) + '-' +
      hash(JSON.stringify([project, item.scope, item.source, item.filePath])).slice(0, 24);
    return { ...item, id, approved: !item.protected && requested.has(id) };
  });
  if (!apply) return { status: 'preview', project, skills: plan };
  if (!requested.size || plan.filter(item => item.approved).length !== requested.size) {
    throw new Error('Only exact, unprotected IDs from the current inventory may be imported');
  }
  const imported = [];
  for (const item of plan.filter(item => item.approved)) {
    const source = canonical(item.filePath);
    if (source !== item.filePath && path.relative(source, item.filePath) !== '') throw new Error('Use canonical paths without symlinks');
    const root = path.dirname(source);
    const digest = fingerprint(root);
    const vault = vaultDir(store);
    const snapshot = path.join(vault, item.id.split('/')[1] + '-' + digest);
    ensureSnapshot(root, snapshot, digest);
    const raw = fs.readFileSync(path.join(snapshot, path.basename(source)), 'utf8');
    const { frontmatter, body } = parseSkillMarkdown(raw);
    const description = String(frontmatter.description || item.description || item.name);
    const existing = store.getCard(item.id);
    if (existing?.sourceDigest === digest) {
      imported.push({ id: item.id, digest, unchanged: true });
      continue;
    }
    for (const old of store.listCards({ project })) {
      if (old.id.startsWith(item.id + '/section-')) store.deleteCard(old.id);
    }
    const base = { plane: 'agent', owner: 'agent', project, sourcePath: source, sourceDigest: digest,
      sourceKind: item.source, sourceScope: item.scope, tags: ['approved-skill'] };
    const chunks = chunkMarkdownByH2(body, 2200);
    const long = byteLength(body) > 2200 || chunks.length !== 1;
    store.upsertCard({ ...base, id: item.id, kind: 'skill', title: item.name, sourceOnly: long,
      triggers: [item.name, description.slice(0, 360)], summary: description.slice(0, 360),
      body: long ? description.slice(0, 360) + '\nConsult the original SKILL.md for the complete procedure before use.' : (body || description).trim() });
    if (long) {
      for (const [index, chunk] of chunks.entries()) {
        const id = item.id + '/section-' + (index + 1);
        store.upsertCard({ ...base, id, kind: 'skill_section', sourceOnly: true, title: (item.name + ': ' + chunk.heading).slice(0, 160),
          triggers: [item.name, chunk.heading], body: chunk.content });
        store.linkCards(item.id, id, 'extends');
      }
    }
    imported.push({ id: item.id, digest, source });
  }
  store.save();
  return { status: 'imported', project, skills: imported };
}

export function restoreVerifiedSkill(store, id, destination) {
  const card = store.getCard(id);
  if (!/^skill\/[a-z0-9][a-z0-9-]*-[a-f0-9]{24}$/.test(id) || card?.kind !== 'skill'
      || !/^[a-f0-9]{64}$/.test(card?.sourceDigest || '')) throw new Error('Verified skill ID required');
  const vault = vaultDir(store);
  const original = path.join(vault, id.split('/')[1] + '-' + card.sourceDigest);
  const destParent = canonical(path.dirname(destination));
  const dest = path.join(destParent, path.basename(destination));
  if (destParent === vault || isWithin(vault, dest) || fs.existsSync(dest)) throw new Error('Restore to a new folder outside the vault');
  if (!fs.lstatSync(original).isDirectory() || fingerprint(original) !== card.sourceDigest) throw new Error('Vault snapshot integrity mismatch');
  ensureSnapshot(original, dest, card.sourceDigest);
  return { status: 'restored', id, destination: dest, digest: card.sourceDigest };
}
