import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const DEFAULT_BUDGET_BYTES = 4000;
export const DEFAULT_HOME = path.join(os.homedir(), '.memory-cards');

// Static Spanish + English stopword set matching Memory Cards v0.1.0 calibration
const STOPWORDS = new Set([
  'a', 'al', 'algo', 'ante', 'asi', 'aun', 'bajo', 'como', 'con', 'contra',
  'cual', 'cuando', 'de', 'del', 'desde', 'donde', 'el', 'ella', 'ellas',
  'ellos', 'en', 'entre', 'era', 'es', 'esa', 'esas', 'ese', 'eso', 'esos',
  'esta', 'estas', 'este', 'esto', 'estos', 'fue', 'ha', 'hace', 'hacer',
  'hacia', 'hasta', 'hay', 'la', 'las', 'le', 'les', 'lo', 'los', 'mas',
  'me', 'mi', 'mis', 'muy', 'no', 'nos', 'o', 'para', 'pero', 'por', 'que',
  'quien', 'se', 'sea', 'ser', 'si', 'sin', 'sobre', 'son', 'su', 'sus',
  'tambien', 'te', 'tiene', 'todo', 'todos', 'tu', 'un', 'una', 'unas',
  'uno', 'unos', 'ya', 'y',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'been', 'have', 'has', 'had', 'not', 'but', 'what', 'when', 'where', 'how',
  'can', 'will', 'just', 'should', 'into', 'over', 'after', 'use', 'using'
]);

// BM25 weights aligned with Memory Cards Go engine (6/8/1 for title/triggers/body)
const FIELD_WEIGHTS = {
  title: 6.0,
  triggers: 8.0,
  body: 1.0
};

/**
 * Normalizes text with NFD diacritic folding (Spanish accents -> ASCII) and tokenizes.
 */
export function tokenize(text) {
  if (!text) return [];
  const normalized = String(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_\-./]+/g, ' ')
    .trim();
  if (!normalized) return [];
  return normalized
    .split(/\s+/)
    .flatMap((tok) => {
      // Split hyphenated/slashed identifiers while keeping full token for exact matches
      const parts = tok.split(/[-_./]+/).filter((p) => p.length >= 2);
      return parts.length > 1 ? [tok, ...parts] : [tok];
    })
    .filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok));
}

export function byteLength(str) {
  return Buffer.byteLength(String(str || ''), 'utf8');
}

export function slugify(text) {
  return String(text || 'card')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72) || 'card';
}

export function contentHash(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

/**
 * Valid planes:
 * - "agent": indexed skills & agent procedures
 * - "user_decision": personal & project architecture decisions ("decisiones de persona")
 * - "knowledge": RAG-less technical documentation & dedicated agent brains
 *
 * Valid kinds:
 * - "skill" | "skill_section" | "skill_index"
 * - "architecture" | "user_preference"
 * - "knowledge" | "knowledge_index"
 * - "procedure"
 */
export class MemoryCardsStore {
  constructor(options = {}) {
    this.homeDir = options.homeDir || process.env.MEMORY_CARDS_HOME || DEFAULT_HOME;
    this.dbPath = options.dbPath || path.join(this.homeDir, 'store.json');
    this.goBinary = options.goBinary || process.env.MEMORY_CARDS_BIN || null;
    this.data = this._load();
  }

  _emptyState() {
    return {
      schemaVersion: '0.2.0',
      updatedAt: new Date().toISOString(),
      cards: {},
      links: [],
      projects: {},
      packs: {}
    };
  }

  _load() {
    if (!fs.existsSync(this.dbPath)) {
      return this._emptyState();
    }
    try {
      const raw = fs.readFileSync(this.dbPath, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        ...this._emptyState(),
        ...parsed,
        cards: parsed.cards || {},
        links: Array.isArray(parsed.links) ? parsed.links : [],
        projects: parsed.projects || {},
        packs: parsed.packs || {}
      };
    } catch {
      return this._emptyState();
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.data.updatedAt = new Date().toISOString();
    const tmp = `${this.dbPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.dbPath);
  }

  /**
   * Optional bridge to the static Go binary (v0.1.0) when available on PATH.
   */
  hasGoBinary() {
    if (!this.goBinary) return false;
    try {
      execFileSync(this.goBinary, ['--version'], { stdio: 'ignore', timeout: 1500 });
      return true;
    } catch {
      return false;
    }
  }

  upsertCard(input) {
    if (!input || !input.title || !input.body) {
      throw new Error('upsertCard requires title and body');
    }
    const id = input.id || `${input.kind || 'card'}/${slugify(input.title)}`;
    const now = new Date().toISOString();
    const existing = this.data.cards[id];

    const card = {
      id,
      title: String(input.title).trim(),
      plane: input.plane || inferPlane(input.kind),
      kind: input.kind || 'procedure',
      owner: input.owner || (input.plane === 'user_decision' ? 'user' : 'agent'),
      domain: input.domain || 'general',
      project: input.project ?? '',
      pack: input.pack ?? '',
      triggers: Array.isArray(input.triggers)
        ? [...new Set(input.triggers.map((t) => String(t).trim()).filter(Boolean))]
        : [],
      tags: Array.isArray(input.tags)
        ? [...new Set(input.tags.map((t) => String(t).trim()).filter(Boolean))]
        : [],
      summary: input.summary ? String(input.summary).trim() : '',
      body: String(input.body).trim(),
      vaultPath: input.vaultPath || '',
      scripts: Array.isArray(input.scripts) ? input.scripts : [],
      sourcePath: input.sourcePath || '',
      revision: existing ? (existing.revision || 1) + 1 : 1,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now
    };

    card.bytes = byteLength(this.formatCardForContext(card));
    this.data.cards[id] = card;
    return card;
  }

  getCard(id) {
    return this.data.cards[id] || null;
  }

  deleteCard(id) {
    if (!this.data.cards[id]) return false;
    delete this.data.cards[id];
    this.data.links = this.data.links.filter((l) => l.from !== id && l.to !== id);
    return true;
  }

  listCards(filter = {}) {
    return Object.values(this.data.cards).filter((c) => {
      if (filter.plane && c.plane !== filter.plane) return false;
      if (filter.kind && c.kind !== filter.kind) return false;
      if (filter.domain && c.domain !== filter.domain) return false;
      if (filter.project !== undefined && c.project !== filter.project) return false;
      if (filter.pack !== undefined && c.pack !== filter.pack) return false;
      if (filter.owner && c.owner !== filter.owner) return false;
      return true;
    });
  }

  linkCards(from, to, relation = 'related') {
    const validRelations = new Set(['requires', 'extends', 'related']);
    if (!validRelations.has(relation)) {
      throw new Error(`Invalid link relation: ${relation}`);
    }
    if (!this.data.cards[from] || !this.data.cards[to]) {
      throw new Error(`Cannot link missing card(s): ${from} -> ${to}`);
    }
    if (from === to) return null;

    const exists = this.data.links.find(
      (l) => l.from === from && l.to === to && l.relation === relation
    );
    if (exists) return exists;

    const edge = { from, to, relation };
    this.data.links.push(edge);
    return edge;
  }

  getOutgoingLinks(cardId, relations = null) {
    return this.data.links.filter(
      (l) => l.from === cardId && (!relations || relations.includes(l.relation))
    );
  }

  formatCardForContext(card) {
    const lines = [
      `### [${card.id}] ${card.title}`,
      `plane: ${card.plane} | kind: ${card.kind} | domain: ${card.domain}${card.project ? ` | project: ${card.project}` : ''}${card.pack ? ` | pack: ${card.pack}` : ''}`
    ];
    if (card.vaultPath) {
      lines.push(`vault: ${card.vaultPath}`);
    }
    if (card.scripts && card.scripts.length > 0) {
      lines.push(`scripts: ${card.scripts.map((s) => `${s.name} (${s.path})`).join(', ')}`);
    }
    lines.push('', card.body);
    return lines.join('\n');
  }

  /**
   * Deterministic BM25 + Activation-Evidence + Two-Phase DAG Subgraph Resolution.
   * Guarantees total returned payload stays strictly within budgetBytes (default 4,000 B).
   */
  resolve(query, options = {}) {
    const budgetBytes = options.budgetBytes ?? DEFAULT_BUDGET_BYTES;
    const queryTokens = [...new Set(tokenize(query))];
    if (queryTokens.length === 0) {
      return {
        status: 'no_match',
        reason: 'empty_query',
        query,
        budgetBytes,
        usedBytes: 0,
        cards: [],
        omitted: []
      };
    }

    const candidates = Object.values(this.data.cards).filter((c) => {
      if (options.plane && c.plane !== options.plane) return false;
      if (options.kind && c.kind !== options.kind) return false;
      if (options.domain && c.domain !== options.domain) return false;
      if (options.pack && c.pack !== options.pack) return false;
      // Project scoping: include matching project + personal ("") unless strictProject is set
      if (options.project !== undefined) {
        if (options.strictProject) {
          if (c.project !== options.project) return false;
        } else if (c.project !== '' && c.project !== options.project) {
          return false;
        }
      }
      return true;
    });

    if (candidates.length === 0) {
      return {
        status: 'no_match',
        reason: 'empty_store',
        query,
        budgetBytes,
        usedBytes: 0,
        cards: [],
        omitted: []
      };
    }

    // Compute IDF across candidates
    const N = candidates.length;
    const docFreq = new Map();
    const tokenizedDocs = candidates.map((card) => {
      const titleToks = tokenize(card.title);
      const triggerToks = tokenize((card.triggers || []).join(' ') + ' ' + (card.tags || []).join(' ') + ' ' + card.domain);
      const bodyToks = tokenize(card.body);
      const uniqueAll = new Set([...titleToks, ...triggerToks, ...bodyToks]);
      for (const tok of uniqueAll) {
        docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
      }
      return { card, titleToks, triggerToks, bodyToks };
    });

    const avgLen = {
      title: Math.max(1, tokenizedDocs.reduce((a, d) => a + d.titleToks.length, 0) / N),
      triggers: Math.max(1, tokenizedDocs.reduce((a, d) => a + d.triggerToks.length, 0) / N),
      body: Math.max(1, tokenizedDocs.reduce((a, d) => a + d.bodyToks.length, 0) / N)
    };

    const k1 = 1.2;
    const b = 0.75;

    const bm25Field = (toks, avg, qt) => {
      let tf = 0;
      for (const t of toks) if (t === qt) tf++;
      if (tf === 0) return 0;
      const df = docFreq.get(qt) || 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      return idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (toks.length / avg))));
    };

    const ranked = tokenizedDocs
      .map((doc) => {
        let score = 0;
        let titleOrTriggerHits = 0;
        let bodyHits = 0;
        for (const qt of queryTokens) {
          const ts = bm25Field(doc.titleToks, avgLen.title, qt);
          const trs = bm25Field(doc.triggerToks, avgLen.triggers, qt);
          const bs = bm25Field(doc.bodyToks, avgLen.body, qt);
          if (ts > 0 || trs > 0) titleOrTriggerHits++;
          if (bs > 0) bodyHits++;
          score += ts * FIELD_WEIGHTS.title + trs * FIELD_WEIGHTS.triggers + bs * FIELD_WEIGHTS.body;
        }
        // Mild project-match boost when project is specified
        if (options.project && doc.card.project === options.project) {
          score *= 1.15;
        }
        return {
          card: doc.card,
          score,
          titleOrTriggerHits,
          bodyHits
        };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score || a.card.id.localeCompare(b.card.id));

    if (ranked.length === 0) {
      return {
        status: 'no_match',
        reason: 'no_bm25_hits',
        query,
        budgetBytes,
        usedBytes: 0,
        cards: [],
        omitted: []
      };
    }

    // Issue #5 calibration: activation-evidence check with safe ranked[1] fallback
    let primary = ranked[0];
    if (primary.titleOrTriggerHits === 0) {
      if (ranked[1] && ranked[1].titleOrTriggerHits > 0 && ranked[1].score >= primary.score * 0.55) {
        primary = ranked[1];
      } else {
        return {
          status: 'no_match',
          reason: 'no_activation_evidence',
          query,
          budgetBytes,
          usedBytes: 0,
          cards: [],
          omitted: []
        };
      }
    }

    // Phase 2: Two-phase DAG subgraph admission within budgetBytes
    const admitted = [];
    const omitted = [];
    const seen = new Set();
    let usedBytes = 0;

    const tryAdmit = (card, role) => {
      if (!card || seen.has(card.id)) return false;
      seen.add(card.id);
      const rendered = this.formatCardForContext(card);
      const size = byteLength(rendered);
      if (usedBytes + size <= budgetBytes) {
        admitted.push({ card, role, bytes: size, rendered });
        usedBytes += size;
        return true;
      }
      omitted.push({ id: card.id, title: card.title, role, bytes: size });
      return false;
    };

    // 1. Primary hit
    if (!tryAdmit(primary.card, 'primary')) {
      return {
        status: 'budget_exceeded',
        reason: 'primary_exceeds_budget',
        query,
        budgetBytes,
        usedBytes: 0,
        cards: [],
        omitted
      };
    }

    // 2. Transitive `requires` closure (BFS)
    const reqQueue = [primary.card.id];
    const reqVisited = new Set([primary.card.id]);
    while (reqQueue.length > 0) {
      const current = reqQueue.shift();
      for (const edge of this.getOutgoingLinks(current, ['requires'])) {
        if (!reqVisited.has(edge.to)) {
          reqVisited.add(edge.to);
          const target = this.getCard(edge.to);
          if (target) {
            tryAdmit(target, 'requires');
            reqQueue.push(edge.to);
          }
        }
      }
    }

    // 3. Direct `extends` and `related` links (best-effort within remaining budget)
    for (const rel of ['extends', 'related']) {
      for (const edge of this.getOutgoingLinks(primary.card.id, [rel])) {
        const target = this.getCard(edge.to);
        if (target) tryAdmit(target, rel);
      }
    }

    // 4. Optional secondary BM25 hits if budget still allows and maxCards not reached
    const maxCards = options.maxCards ?? 4;
    for (const r of ranked) {
      if (admitted.length >= maxCards) break;
      if (r.card.id === primary.card.id) continue;
      if (r.titleOrTriggerHits === 0) continue;
      if (r.score < primary.score * 0.45) continue;
      tryAdmit(r.card, 'secondary');
    }

    return {
      status: 'matched',
      query,
      budgetBytes,
      usedBytes,
      cards: admitted.map((a) => ({
        id: a.card.id,
        title: a.card.title,
        plane: a.card.plane,
        kind: a.card.kind,
        domain: a.card.domain,
        project: a.card.project,
        pack: a.card.pack,
        vaultPath: a.card.vaultPath,
        scripts: a.card.scripts,
        role: a.role,
        bytes: a.bytes,
        rendered: a.rendered
      })),
      omitted
    };
  }
}

function inferPlane(kind) {
  if (!kind) return 'agent';
  if (kind === 'architecture' || kind === 'user_preference') return 'user_decision';
  if (kind === 'knowledge' || kind === 'knowledge_index') return 'knowledge';
  return 'agent';
}
