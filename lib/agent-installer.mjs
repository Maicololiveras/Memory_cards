import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_VERSION = '0.2.0';
export const SUPPORTED_TARGETS = [
  'claude',
  'antigravity',
  'opencode',
  'codex',
  'cursor',
  'gemini',
  'kiro',
  'pi'
];

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODEX_BEGIN = '# gentle-ai:memory-cards:begin';
const CODEX_END = '# gentle-ai:memory-cards:end';

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

function buildStdioMcpEntry(command, dbPath) {
  const args = dbPath ? ['-db', dbPath, 'mcp'] : ['mcp'];
  return { command, args };
}

function buildOpenCodeMcpEntry(command, dbPath) {
  const cmd = dbPath ? [command, '-db', dbPath, 'mcp'] : [command, 'mcp'];
  return {
    type: 'local',
    command: cmd,
    enabled: true
  };
}

function upsertJsonMcp(filePath, rootKey, entry, { dryRun = false, uninstall = false } = {}) {
  const exists = fs.existsSync(filePath);
  if (uninstall && !exists) {
    return { path: filePath, changed: false, status: 'unchanged' };
  }
  const doc = readJsonSafe(filePath);
  const section = (doc[rootKey] && typeof doc[rootKey] === 'object' && !Array.isArray(doc[rootKey]))
    ? { ...doc[rootKey] }
    : {};

  if (uninstall) {
    if (!Object.prototype.hasOwnProperty.call(section, 'memory-cards')) {
      return { path: filePath, changed: false, status: 'unchanged' };
    }
    delete section['memory-cards'];
    doc[rootKey] = section;
    if (!dryRun) {
      atomicWrite(filePath, JSON.stringify(doc, null, 2) + '\n');
    }
    return { path: filePath, changed: true, status: dryRun ? 'would_remove' : 'removed' };
  }

  const prev = JSON.stringify(section['memory-cards']);
  const next = JSON.stringify(entry);
  if (prev === next) {
    return { path: filePath, changed: false, status: 'already_configured' };
  }
  section['memory-cards'] = entry;
  doc[rootKey] = section;
  if (!dryRun) {
    atomicWrite(filePath, JSON.stringify(doc, null, 2) + '\n');
  }
  return { path: filePath, changed: true, status: dryRun ? 'would_configure' : 'configured' };
}

function escapeTomlString(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function upsertCodexToml(filePath, command, dbPath, { dryRun = false, uninstall = false } = {}) {
  const exists = fs.existsSync(filePath);
  const raw = exists ? fs.readFileSync(filePath, 'utf8') : '';
  const blockRegex = new RegExp(
    `\\n?${CODEX_BEGIN}[\\s\\S]*?${CODEX_END}\\n?`,
    'g'
  );

  if (uninstall) {
    if (!exists || !blockRegex.test(raw)) {
      return { path: filePath, changed: false, status: 'unchanged' };
    }
    const cleaned = raw.replace(blockRegex, '\n').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
    if (!dryRun) {
      atomicWrite(filePath, cleaned.endsWith('\n') || cleaned === '' ? cleaned : `${cleaned}\n`);
    }
    return { path: filePath, changed: true, status: dryRun ? 'would_remove' : 'removed' };
  }

  const argsArr = dbPath ? ['-db', dbPath, 'mcp'] : ['mcp'];
  const argsToml = argsArr.map((a) => `"${escapeTomlString(a)}"`).join(', ');
  const block = [
    CODEX_BEGIN,
    '[mcp_servers.memory-cards]',
    `command = "${escapeTomlString(command)}"`,
    `args = [${argsToml}]`,
    CODEX_END
  ].join('\n');

  const stripped = raw.replace(blockRegex, '\n').trimEnd();
  const next = stripped ? `${stripped}\n\n${block}\n` : `${block}\n`;
  if (raw === next) {
    return { path: filePath, changed: false, status: 'already_configured' };
  }
  if (!dryRun) {
    atomicWrite(filePath, next);
  }
  return { path: filePath, changed: true, status: dryRun ? 'would_configure' : 'configured' };
}

function upsertPiNativeExtension(homeDir, { dryRun = false, uninstall = false } = {}) {
  const settingsPath = path.join(homeDir, '.pi', 'agent', 'settings.json');
  const extPath = path.join(PACKAGE_ROOT, 'extensions', 'memory-cards.js');
  const skillPath = path.join(PACKAGE_ROOT, 'skills', 'memory-cards');
  const exists = fs.existsSync(settingsPath);
  if (uninstall && !exists) {
    return { path: settingsPath, changed: false, status: 'unchanged' };
  }

  const doc = readJsonSafe(settingsPath);
  const extensions = Array.isArray(doc.extensions) ? [...doc.extensions] : [];
  const skills = Array.isArray(doc.skills) ? [...doc.skills] : [];

  if (uninstall) {
    const nextExt = extensions.filter((p) => p !== extPath && !String(p).endsWith(path.join('extensions', 'memory-cards.js')));
    const nextSkills = skills.filter((p) => p !== skillPath && !String(p).endsWith(path.join('skills', 'memory-cards')));
    const changed = nextExt.length !== extensions.length || nextSkills.length !== skills.length;
    if (!changed) return { path: settingsPath, changed: false, status: 'unchanged' };
    doc.extensions = nextExt;
    doc.skills = nextSkills;
    if (!dryRun) {
      atomicWrite(settingsPath, JSON.stringify(doc, null, 2) + '\n');
    }
    return { path: settingsPath, changed: true, status: dryRun ? 'would_remove' : 'removed' };
  }

  let changed = false;
  if (!extensions.includes(extPath)) {
    extensions.push(extPath);
    changed = true;
  }
  if (!skills.includes(skillPath)) {
    skills.push(skillPath);
    changed = true;
  }
  if (!changed) {
    return { path: settingsPath, changed: false, status: 'already_configured' };
  }
  doc.extensions = extensions;
  doc.skills = skills;
  if (!dryRun) {
    atomicWrite(settingsPath, JSON.stringify(doc, null, 2) + '\n');
  }
  return { path: settingsPath, changed: true, status: dryRun ? 'would_configure' : 'configured' };
}

export function getTargetOwnedPaths(target, homeDir = os.homedir()) {
  switch (target) {
    case 'claude':
      return [path.join(homeDir, '.claude.json')];
    case 'antigravity':
      return [
        path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
        path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json')
      ];
    case 'opencode':
      return [path.join(homeDir, '.config', 'opencode', 'opencode.json')];
    case 'codex':
      return [path.join(homeDir, '.codex', 'config.toml')];
    case 'cursor':
      return [path.join(homeDir, '.cursor', 'mcp.json')];
    case 'gemini':
      return [path.join(homeDir, '.gemini', 'settings.json')];
    case 'kiro':
      return [path.join(homeDir, '.kiro', 'settings', 'mcp.json')];
    case 'pi':
      return [path.join(homeDir, '.pi', 'agent', 'settings.json')];
    default:
      throw new Error(`Unsupported target "${target}". Supported targets: ${SUPPORTED_TARGETS.join(', ')}`);
  }
}

export function detectInstalledTargets(homeDir = os.homedir()) {
  const checks = [
    ['claude', [path.join(homeDir, '.claude'), path.join(homeDir, '.claude.json')]],
    ['antigravity', [path.join(homeDir, '.gemini', 'antigravity'), path.join(homeDir, '.gemini', 'config')]],
    ['opencode', [path.join(homeDir, '.config', 'opencode')]],
    ['codex', [path.join(homeDir, '.codex')]],
    ['cursor', [path.join(homeDir, '.cursor')]],
    ['gemini', [path.join(homeDir, '.gemini')]],
    ['kiro', [path.join(homeDir, '.kiro')]],
    ['pi', [path.join(homeDir, '.pi'), path.join(homeDir, '.gentle-shell')]]
  ];
  const detected = [];
  for (const [target, dirs] of checks) {
    if (dirs.some((d) => fs.existsSync(d))) {
      detected.push(target);
    }
  }
  return detected;
}

export function installForAgents(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const command = options.command || 'memory-cards';
  const dbPath = options.dbPath || '';
  const dryRun = Boolean(options.dryRun);
  const uninstall = Boolean(options.uninstall);
  const location = options.location || 'global';

  if (location !== 'global') {
    throw new Error(`Unsupported location "${location}". Only "global" is supported in v${PACKAGE_VERSION}.`);
  }

  let targets = Array.isArray(options.targets) ? options.targets : [];
  if (targets.length === 1 && targets[0] === 'all') {
    targets = [...SUPPORTED_TARGETS];
  } else if (targets.length === 0) {
    targets = detectInstalledTargets(homeDir);
  }

  // Validate all targets before mutating any file (matches gentle-ai contract)
  for (const t of targets) {
    if (!SUPPORTED_TARGETS.includes(t)) {
      throw new Error(`Unsupported target "${t}". Supported targets: ${SUPPORTED_TARGETS.join(', ')}`);
    }
  }

  const results = [];
  const ownedPaths = [];

  for (const target of targets) {
    const paths = getTargetOwnedPaths(target, homeDir);
    ownedPaths.push(...paths);

    if (target === 'pi') {
      const r = upsertPiNativeExtension(homeDir, { dryRun, uninstall });
      results.push({ target, mode: 'native-extension', ...r });
      continue;
    }

    if (target === 'opencode') {
      const r = upsertJsonMcp(paths[0], 'mcp', buildOpenCodeMcpEntry(command, dbPath), { dryRun, uninstall });
      results.push({ target, mode: 'mcp-local', ...r });
      continue;
    }

    if (target === 'codex') {
      const r = upsertCodexToml(paths[0], command, dbPath, { dryRun, uninstall });
      results.push({ target, mode: 'mcp-toml', ...r });
      continue;
    }

    const entry = buildStdioMcpEntry(command, dbPath);
    for (const p of paths) {
      const r = upsertJsonMcp(p, 'mcpServers', entry, { dryRun, uninstall });
      results.push({ target, mode: 'mcp-stdio', ...r });
    }
  }

  return {
    version: PACKAGE_VERSION,
    action: uninstall ? 'uninstall' : 'install',
    location,
    dryRun,
    targets,
    ownedPaths: Array.from(new Set(ownedPaths)),
    results
  };
}
