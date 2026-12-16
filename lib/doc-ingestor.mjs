import fs from 'node:fs';
import path from 'node:path';
import { byteLength, contentHash, slugify, tokenize } from './store.mjs';
import { chunkMarkdownByH2 } from './skill-indexer.mjs';

const SUPPORTED_DOC_EXTS = new Set(['.md', '.txt', '.markdown', '.rst']);

function collectDocs(inputPath) {
  if (!fs.existsSync(inputPath)) return [];
  const stat = fs.statSync(inputPath);
  if (stat.isFile()) {
    return SUPPORTED_DOC_EXTS.has(path.extname(inputPath).toLowerCase()) ? [inputPath] : [];
  }
  const files = [];
  for (const entry of fs.readdirSync(inputPath, { withFileTypes: true })) {
    const full = path.join(inputPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectDocs(full));
    } else if (entry.isFile() && SUPPORTED_DOC_EXTS.has(path.extname(entry.name).toLowerCase())) {
      files.push(full);
    }
  }
  return files;
}

/**
 * RAG-less Technical Docs & Domain Brain Ingestor:
 * Converts scattered technical documentation or business playbooks (e.g., product sales,
 * objection handling, WhatsApp support SOPs) into atomic <= 4 KB linked Memory Cards
 * grouped in a named `pack` — zero vector DB, zero embeddings.
 */
export function ingestTechnicalDocs(store, options = {}) {
  const { inputPath, pack, domain = 'knowledge', maxChunkBytes = 2600 } = options;
  if (!inputPath || !pack) {
    throw new Error('ingestTechnicalDocs requires inputPath and pack');
  }
  const packSlug = slugify(pack);
  const files = collectDocs(inputPath);
  if (files.length === 0) {
    return { pack: packSlug, filesProcessed: 0, cardsCreated: 0, linksCreated: 0, cards: [] };
  }

  const createdCards = [];
  const tokenSets = new Map();

  for (const filePath of files) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const relName = path.basename(filePath, path.extname(filePath));
    const fileSlug = slugify(relName);
    const chunks = chunkMarkdownByH2(raw, maxChunkBytes);

    let prevId = null;
    for (let i = 0; i < chunks.length; i++) {
      const ch = chunks[i];
      const headingSlug = slugify(ch.heading).slice(0, 32);
      const cardId = `kb/${packSlug}/${fileSlug}-${i + 1}-${headingSlug}`;
      const triggers = [
        packSlug,
        relName,
        ...tokenize(ch.heading),
        ...extractTopKeywords(ch.content, 6)
      ];

      const card = store.upsertCard({
        id: cardId,
        title: `${relName}: ${ch.heading}`,
        plane: 'knowledge',
        kind: 'knowledge',
        owner: 'user',
        domain,
        pack: packSlug,
        triggers,
        tags: ['knowledge-pack', packSlug, domain],
        body: ch.content,
        sourcePath: filePath
      });

      createdCards.push(card);
      tokenSets.set(cardId, new Set(tokenize(`${ch.heading} ${ch.content}`)));

      // Link sequential sections within the same document
      if (prevId) {
        store.linkCards(prevId, cardId, 'extends');
      }
      prevId = cardId;
    }
  }

  // Deterministic cross-document concept linking (replaces semantic/vector search with explicit DAG edges)
  let linksCreated = 0;
  for (let i = 0; i < createdCards.length; i++) {
    const a = createdCards[i];
    const setA = tokenSets.get(a.id);
    for (let j = i + 1; j < createdCards.length; j++) {
      const b = createdCards[j];
      if (a.sourcePath === b.sourcePath) continue;
      const setB = tokenSets.get(b.id);
      const overlap = countSharedRareTokens(setA, setB);
      if (overlap >= 3) {
        if (store.linkCards(a.id, b.id, 'related')) linksCreated++;
        if (store.linkCards(b.id, a.id, 'related')) linksCreated++;
      }
    }
  }

  // Create Pack Index Card so any dedicated agent (e.g., WhatsApp bot) has a 1-hop map
  const indexId = `kb/${packSlug}/index`;
  const indexLines = [
    `Knowledge Brain Index for \`${packSlug}\` (${createdCards.length} atomic cards, RAG-less FTS5/BM25 + DAG).`,
    'Resolve by topic or fetch specific card IDs:',
    ''
  ];
  for (const c of createdCards.slice(0, 40)) {
    indexLines.push(`- \`${c.id}\`: ${c.title}`);
  }
  const indexCard = store.upsertCard({
    id: indexId,
    title: `Knowledge Pack Index: ${pack}`,
    plane: 'knowledge',
    kind: 'knowledge_index',
    owner: 'user',
    domain,
    pack: packSlug,
    triggers: [pack, packSlug, domain, 'index', 'indice', 'documentacion', 'docs'],
    tags: ['knowledge-index', packSlug],
    body: indexLines.join('\n')
  });

  store.data.packs[packSlug] = {
    pack: packSlug,
    displayName: pack,
    domain,
    indexCardId: indexId,
    cardCount: createdCards.length + 1,
    updatedAt: new Date().toISOString()
  };

  store.save();

  return {
    pack: packSlug,
    indexCardId: indexId,
    indexBytes: indexCard.bytes,
    filesProcessed: files.length,
    cardsCreated: createdCards.length + 1,
    linksCreated,
    cards: createdCards.map((c) => ({ id: c.id, title: c.title, bytes: c.bytes }))
  };
}

/**
 * Exports a lightweight, self-contained `.mcpack.json` knowledge brain that can be
 * attached directly to a dedicated specialist agent (e.g., WhatsApp sales/support agent).
 */
export function exportKnowledgePack(store, packName, outFilePath) {
  const packSlug = slugify(packName);
  const cards = store.listCards({ pack: packSlug });
  if (cards.length === 0) {
    throw new Error(`No cards found for pack "${packSlug}"`);
  }
  const cardIdSet = new Set(cards.map((c) => c.id));
  const links = store.data.links.filter((l) => cardIdSet.has(l.from) && cardIdSet.has(l.to));

  const payload = {
    format: 'memory-cards-pack/v0.2.0',
    pack: packSlug,
    exportedAt: new Date().toISOString(),
    cardCount: cards.length,
    linkCount: links.length,
    checksum: contentHash({ cards: cards.map((c) => c.id), links }),
    routerSkill: [
      `# Dedicated Agent Brain: ${packSlug}`,
      `Query this pack via Memory Cards before answering user questions.`,
      `- Always resolve with \`pack="${packSlug}"\` (budget <= 4,000 B).`,
      `- Follow \`requires\` / \`extends\` / \`related\` links when deeper context is needed.`,
      `- Never guess undocumented pricing, policies, or procedures.`
    ].join('\n'),
    cards,
    links
  };

  const json = JSON.stringify(payload, null, 2);
  if (outFilePath) {
    fs.mkdirSync(path.dirname(outFilePath), { recursive: true });
    fs.writeFileSync(outFilePath, json, 'utf8');
  }
  return {
    pack: packSlug,
    cardCount: cards.length,
    linkCount: links.length,
    bytes: byteLength(json),
    outFilePath: outFilePath || null,
    payload
  };
}

/**
 * Mounts/imports an exported `.mcpack.json` into a target agent's Memory Cards store.
 */
export function mountKnowledgePack(store, packFilePath) {
  const raw = fs.readFileSync(packFilePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed.cards)) {
    throw new Error('Invalid .mcpack.json: missing cards array');
  }
  let importedCards = 0;
  let importedLinks = 0;
  for (const card of parsed.cards) {
    store.upsertCard(card);
    importedCards++;
  }
  for (const link of parsed.links || []) {
    if (store.linkCards(link.from, link.to, link.relation)) {
      importedLinks++;
    }
  }
  store.data.packs[parsed.pack] = {
    pack: parsed.pack,
    displayName: parsed.pack,
    cardCount: importedCards,
    mountedFrom: packFilePath,
    updatedAt: new Date().toISOString()
  };
  store.save();
  return { pack: parsed.pack, importedCards, importedLinks };
}

function extractTopKeywords(text, limit = 6) {
  const counts = new Map();
  for (const tok of tokenize(text)) {
    if (tok.length < 4) continue;
    counts.set(tok, (counts.get(tok) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([tok]) => tok);
}

function countSharedRareTokens(setA, setB) {
  let shared = 0;
  for (const tok of setA) {
    if (tok.length >= 5 && setB.has(tok)) shared++;
  }
  return shared;
}
