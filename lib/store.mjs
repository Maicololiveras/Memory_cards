import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const DEFAULT_BUDGET_BYTES = 4000;
export const DEFAULT_HOME = path.join(os.homedir(), '.memory-cards');

// In-memory store cache keyed by resolved dbPath, invalidated by file mtimeMs + size
const _storeCache = new Map();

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
const lexicalCards = new WeakMap();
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

function statSignature(filePath) {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    return `${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * Returns an in-memory cached MemoryCardsStore invalidated automatically
 * whenever store.json's mtimeMs or size changes on disk.
 */
export function getCachedStore(options = {}) {
  const homeDir = options.homeDir || process.env.MEMORY_CARDS_HOME || DEFAULT_HOME;
  const dbPath = path.resolve(options.dbPath || path.join(homeDir, 'store.json'));
  const sig = statSignature(dbPath);
  const hit = _storeCache.get(dbPath);
  if (hit && hit.sig === sig) {
    return hit.store;
  }
  const store = new MemoryCardsStore({ ...options, homeDir, dbPath });
  _storeCache.set(dbPath, { sig, store });
  return store;
}

export function clearStoreCache(dbPath = null) {
  if (dbPath) {
    _storeCache.delete(path.resolve(dbPath));
  } else {
    _storeCache.clear();
  }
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
    this.dbPath = path.resolve(options.dbPath || path.join(this.homeDir, 'store.json'));
    this.goBinary = options.goBinary || process.env.MEMORY_CARDS_BIN || null;
    // The pre-read signature protects a writer if the file changes during its read.
    this._sig = statSignature(this.dbPath);
    this.data = this._load();
  }

  _emptyState() {
    return {
      schemaVersion: '0.2.0',
      updatedAt: new Date().toISOString(),
      cards: {},
      links: [],
      projects: {},
      packs: {},
      precomputed: {
        catalogSummary: null,
        projectBriefs: {}
      }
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
        packs: parsed.packs || {},
        precomputed: parsed.precomputed || { catalogSummary: null, projectBriefs: {} }
      };
    } catch (cause) {
      throw new Error('Memory Cards store cannot be read; keep it intact and restore from backup.', { cause });
    }
  }

  /**
   * Recomputes lightweight session-start artifacts (catalogSummary + projectBriefs)
   * on write so session_start / before_agent_start stay < 5 ms with zero scanning.
   */
  refreshPrecomputed(defaultBriefBudget = 2500) {
    const allCards = Object.values(this.data.cards);
    let skills = 0;
    let userDecisions = 0;
    const packSet = new Set();
    const projectKeys = new Set(Object.keys(this.data.projects || {}));

    for (const c of allCards) {
      if (c.plane === 'agent' && c.kind === 'skill') skills++;
      else if (c.plane === 'user_decision') {
        userDecisions++;
        if (c.project) projectKeys.add(c.project);
      } else if (c.plane === 'knowledge') {
        packSet.add(c.pack || c.domain || 'default');
      }
    }

    const totals = {
      cards: allCards.length,
      links: this.data.links.length,
      skills,
      user_decisions: userDecisions,
      knowledge_packs: packSet.size
    };

    const catalogTag =
      totals.cards > 0
        ? `<memory_cards_catalog_summary skills="${totals.skills}" user_decisions="${totals.user_decisions}" knowledge_packs="${totals.knowledge_packs}" />`
        : '';

    const projectBriefs = {};
    for (const projectKey of projectKeys) {
      const binding = this.data.projects[projectKey];
      const projectCards = this.listCards({ plane: 'user_decision', project: projectKey });
      const ordered = [];
      const seen = new Set();

      if (binding && this.getCard(binding.primaryCardId)) {
        const primary = this.getCard(binding.primaryCardId);
        ordered.push(primary);
        seen.add(primary.id);
        for (const edge of this.getOutgoingLinks(primary.id, ['requires'])) {
          const dep = this.getCard(edge.to);
          if (dep && !seen.has(dep.id)) {
            ordered.push(dep);
            seen.add(dep.id);
          }
        }
      }
      for (const c of projectCards) {
        if (!seen.has(c.id)) {
          ordered.push(c);
          seen.add(c.id);
        }
      }

      const included = [];
      let usedBytes = 0;
      for (const card of ordered) {
        const block = this.formatCardForContext(card);
        const sz = byteLength(block);
        if (usedBytes + sz <= defaultBriefBudget) {
          included.push({ id: card.id, title: card.title, bytes: sz, rendered: block });
          usedBytes += sz;
        }
      }

      if (included.length > 0) {
        const brief = included.map((c) => c.rendered).join('\n\n');
        projectBriefs[projectKey] = {
          found: true,
          projectKey,
          usedBytes,
          budgetBytes: defaultBriefBudget,
          cards: included.map((c) => ({ id: c.id, title: c.title, bytes: c.bytes })),
          brief,
          renderedBlock: `<memory_cards_project_architecture project="${projectKey}" bytes="${usedBytes}">\n${brief}\n</memory_cards_project_architecture>`
        };
      }
    }

    this.data.precomputed = {
      catalogSummary: { totals, renderedTag: catalogTag },
      projectBriefs
    };
    return this.data.precomputed;
  }

  /**
   * Fast-path (< 1 ms) getter for session_start / before_agent_start injection.
   */
  getPrecomputedSessionContext(projectKey = '') {
    if (!this.data.precomputed || !this.data.precomputed.catalogSummary) {
      this.refreshPrecomputed();
    }
    const summary = this.data.precomputed.catalogSummary;
    const key = projectKey ? slugify(projectKey) : '';
    const brief =
      (key && this.data.precomputed.projectBriefs && this.data.precomputed.projectBriefs[key]) ||
      { found: false, projectKey: key, usedBytes: 0, brief: '', renderedBlock: '' };
    return {
      projectBrief: brief,
      catalogSummary: summary.totals,
      catalogTag: summary.renderedTag
    };
  }

  save() {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
    const lockPath = this.dbPath + '.lock';
    let lock;
    try {
      lock = fs.openSync(lockPath, 'wx', 0o600);
    } catch (cause) {
      clearStoreCache(this.dbPath);
      throw new Error('Memory Cards store is busy or unavailable; retry after reopening it.', { cause });
    }
    const tmp = this.dbPath + '.tmp.' + crypto.randomUUID();
    try {
      if (this._sig !== statSignature(this.dbPath)) {
        clearStoreCache(this.dbPath);
        throw new Error('Memory Cards store changed; reopen it before saving.');
      }
      this.data.updatedAt = new Date().toISOString();
      this.refreshPrecomputed();
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.dbPath);
      this._sig = statSignature(this.dbPath);
      _storeCache.set(this.dbPath, { sig: this._sig, store: this });
    } finally {
      try { fs.rmSync(tmp, { force: true }); } finally {
        try { fs.closeSync(lock); } finally { fs.unlinkSync(lockPath); }
      }
    }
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
      sourceDigest: input.sourceDigest || '',
      sourceKind: input.sourceKind || '',
      sourceScope: input.sourceScope || '',
      sourceOnly: input.sourceOnly === true,
      ...(input.provenance ? { provenance: structuredClone(input.provenance) } : {}),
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
    if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 0 || budgetBytes > DEFAULT_BUDGET_BYTES) {
      return { status: 'budget_exceeded', reason: 'invalid_budget', query, budgetBytes, usedBytes: 0, cards: [], omitted: [] };
    }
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

    const inScope = (c) => {
      if (!c) return false;
      if (options.visible && !options.visible(c)) return false;
      if (options.project !== undefined && c.project !== '' && c.project !== options.project) return false;
      return true;
    };
    const candidates = Object.values(this.data.cards).filter((c) => {
      if (!inScope(c)) return false;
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

    // Compile lexical terms once per immutable card revision. Citation text and ranking are unchanged.
    const N = candidates.length;
    const docFreq = new Map();
    const tokenizedDocs = candidates.map((card) => {
      let lexical = lexicalCards.get(card);
      if (!lexical) {
        const field = (text) => {
          const words = tokenize(text);
          const counts = new Map();
          for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
          return { length: words.length, counts };
        };
        lexical = {
          titleToks: field(card.title),
          triggerToks: field((card.triggers || []).join(' ') + ' ' + (card.tags || []).join(' ') + ' ' + card.domain),
          bodyToks: field(card.body)
        };
        lexicalCards.set(card, lexical);
      }
      for (const tok of queryTokens) {
        if (lexical.titleToks.counts.has(tok) || lexical.triggerToks.counts.has(tok) || lexical.bodyToks.counts.has(tok)) {
          docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
        }
      }
      return { card, ...lexical };
    });

    const avgLen = {
      title: Math.max(1, tokenizedDocs.reduce((a, d) => a + d.titleToks.length, 0) / N),
      triggers: Math.max(1, tokenizedDocs.reduce((a, d) => a + d.triggerToks.length, 0) / N),
      body: Math.max(1, tokenizedDocs.reduce((a, d) => a + d.bodyToks.length, 0) / N)
    };

    const k1 = 1.2;
    const b = 0.75;

    const bm25Field = (toks, avg, qt) => {
      const tf = toks.counts.get(qt) || 0;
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
        // Give a small preference to the local owner's own decision.
        if (doc.card.owner === 'team') score *= 0.85;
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

    // Do not pick between essentially tied same-name procedures by opaque ID.
    if (options.abstainAmbiguous) {
      const conflict = ranked.find(hit => hit.card.id !== primary.card.id && hit.titleOrTriggerHits > 0
        && hit.card.title === primary.card.title && hit.score >= primary.score * 0.90);
      if (conflict) return { status: 'ambiguous', query, budgetBytes, usedBytes: 0, cards: [], omitted: [],
        candidates: [primary.card, conflict.card].map(card => ({ id: card.id, title: card.title, sourcePath: card.sourcePath })) };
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
    const missing = [];
    const reqQueue = [primary.card.id];
    const reqVisited = new Set([primary.card.id]);
    while (reqQueue.length > 0) {
      const current = reqQueue.shift();
      for (const edge of this.getOutgoingLinks(current, ['requires'])) {
        if (!reqVisited.has(edge.to)) {
          reqVisited.add(edge.to);
          const target = this.getCard(edge.to);
          if (!inScope(target)) {
            missing.push(edge.to);
          } else {
            if (!tryAdmit(target, 'requires')) missing.push(edge.to);
            reqQueue.push(edge.to);
          }
        }
      }
    }

    // Never expose partial mandatory procedures as ready to execute.
    if (missing.length) {
      return { status: 'incomplete', reason: 'required_cards_unavailable', query, budgetBytes,
        usedBytes: 0, cards: [], missing, omitted };
    }

    // Optional cards with independent prerequisites are resolved separately.
    const optional = (card) => inScope(card) && this.getOutgoingLinks(card.id, ['requires']).length === 0;

    // 3. Direct `extends` and `related` links (best-effort within remaining budget)
    for (const rel of ['extends', 'related']) {
      for (const edge of this.getOutgoingLinks(primary.card.id, [rel])) {
        const target = this.getCard(edge.to);
        if (optional(target)) tryAdmit(target, rel);
      }
    }

    // 4. Optional secondary BM25 hits if budget still allows and maxCards not reached
    const maxCards = options.maxCards ?? 4;
    for (const r of ranked) {
      if (admitted.length >= maxCards) break;
      if (r.card.id === primary.card.id) continue;
      if (r.titleOrTriggerHits === 0) continue;
      if (r.score < primary.score * 0.45) continue;
      if (optional(r.card)) tryAdmit(r.card, 'secondary');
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
        sourceOnly: a.card.sourceOnly,
        sourcePath: a.card.sourcePath,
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
