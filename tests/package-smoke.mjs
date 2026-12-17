import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

assert.ok(process.env.npm_execpath, 'Run through npm run test:package');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-pack-'));
const npm = (args, cwd) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, encoding: 'utf8' });
try {
  const [pack] = JSON.parse(npm(['pack', '--json', '--pack-destination', temp], process.cwd()));
  fs.writeFileSync(path.join(temp, 'package.json'), '{"name":"smoke","private":true}');
  npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', path.join(temp, pack.filename)], temp);
  const modules = path.join(temp, 'node_modules');
  const app = path.join(modules, 'memory-cards');
  const packageJSON = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  const launcher = path.join(modules, '.bin', process.platform === 'win32' ? 'memory-cards-ext.cmd' : 'memory-cards-ext');
  assert.ok(fs.existsSync(launcher), 'npm generated a platform launcher');
  const cli = path.join(app, packageJSON.bin['memory-cards-ext']);
  assert.ok(fs.existsSync(cli));
  const output = npm(['exec', '--offline', '--', 'memory-cards-ext', '--version'], temp);
  assert.equal(output.trim(), packageJSON.version);
  const entry = await import(pathToFileURL(path.join(app, packageJSON.pi.extensions[0])).href);
  assert.equal(typeof entry.default, 'function');
  console.log('Packed npm CLI and native extension loaded from node_modules.');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
