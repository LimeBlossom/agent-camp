#!/usr/bin/env node
'use strict';

// Export audit for machine, studio, and telemetry identifiers that must not
// appear in public exports. Patterns are stored in rot13 so this file never
// matches itself.
const fs = require('node:fs');
const path = require('node:path');

const rot13 = (s) => s.replace(/[a-z]/gi, (c) => {
  const base = c <= 'Z' ? 65 : 97;
  return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
});

const DENYLIST_ROT13 = [
  'juvgrxavtug',
  'qrzqrz',
  'oybffbz',
  'cynlsno',
];

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DENY_RE = new RegExp(`(?:${DENYLIST_ROT13.map(rot13).map(escapeRegex).join('|')})`, 'i');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'out']);
const isSkippedDir = (name) => SKIP_DIRS.has(name) || name.startsWith('dist');
const unescapeText = (text) => text.replace(/\\[nrtbfv0]/g, ' ');

function walkFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // public-export.sh removes only the root research/ folder; nested ones ship.
        const removedByExport = dir === rootDir && entry.name === 'research';
        if (!removedByExport && !isSkippedDir(entry.name)) walk(fullPath);
      } else if (entry.isFile() && entry.name !== '.git') {
        out.push(fullPath);
      }
    }
  };
  walk(rootDir);
  return out;
}

// The one allowed use of a denylisted name (Lime's ruling, card 598): the public repo's own
// address, which the updater and repo links need. Exact and case-sensitive; only ".git" may extend it.
const PUBLIC_REPO = 'LimeBlossom/agent-camp';
const PUBLIC_REPO_RE = new RegExp(`(?<![\\w-])${PUBLIC_REPO}(?=(?:\\.git)?(?!\\.?[\\w-]))`, 'g');

function findLeak(text, relPath) {
  const pathHit = DENY_RE.exec(relPath);
  if (pathHit) return pathHit[0];
  const contentHit = DENY_RE.exec(unescapeText(text).replace(PUBLIC_REPO_RE, ''));
  if (contentHit) return contentHit[0];
  return null;
}

function auditTree(rootDir) {
  const offenders = [];
  for (const fullPath of walkFiles(rootDir)) {
    const rel = path.relative(rootDir, fullPath);
    const buf = fs.readFileSync(fullPath);
    const text = buf.includes(0) ? '' : buf.toString('utf8');
    const hit = findLeak(text, rel);
    if (hit) {
      offenders.push(`${rel}: denylisted identifier (${rot13(hit)} in rot13)`);
    }
  }
  return offenders;
}

module.exports = {
  identityBrandOffenders: (dir) => identityBrandOffenders(dir),
  DENYLIST_ROT13,
  DENY_RE,
  rot13,
  findLeak,
  auditTree,
  brandWarnings,
};

// Upstream branding is a warning, never a failure: the app's source still carries the
// upstream name, so only public-facing text is scanned. Credit between the markers is exempt,
// as are the hire manifest format id (munder-difflin/hire@1) and the deep-link scheme (munderdifflin://).
const BRAND_RE = /munder[\s_-]?diffl(?!in\/hire@|in:\/\/)/i;
const PUBLIC_TEXT_RE = /^(?:[^/]+\.md|\.github\/.+|docs\/.+\.(?:md|html|txt)|build\/release-notes\.md)$/;
const CREDIT_RE = /<!-- upstream-credit -->[\s\S]*?<!-- \/upstream-credit -->/g;

function brandWarnings(dir) {
  const warnings = [];
  for (const fullPath of walkFiles(dir)) {
    const rel = path.relative(dir, fullPath).split(path.sep).join('/');
    if (!PUBLIC_TEXT_RE.test(rel)) continue;
    // Blank the credit sections but keep their newlines, so line numbers stay true.
    const text = fs.readFileSync(fullPath, 'utf8').replace(CREDIT_RE, (s) => s.replace(/[^\n]/g, ''));
    text.split('\n').forEach((line, i) => {
      if (BRAND_RE.test(line)) warnings.push(`${rel}:${i + 1}: upstream branding outside a credit section`);
    });
  }
  return warnings;
}

// The files that name the installed app must carry Camp's name, so these fail the audit.
// The deep-link scheme and hire format id stay, as does the credit (package.json's author).
const IDENTITY_FILES = ['package.json', 'src/renderer/index.html', 'src/shared/themePack.ts', 'src/shared/updateState.ts'];
const IDENTITY_DIR = 'src/renderer/src/i18n/locales';
const OLD_NAME_RE = /munder[ -]difflin(?!\/hire@)|munderdifflin(?!:\/\/|\s*$)|munderdiffl(?!in)|poke camp/i;

function identityBrandOffenders(rootDir) {
  const list = (rel) => (fs.existsSync(path.join(rootDir, rel)) ? fs.readdirSync(path.join(rootDir, rel)) : []);
  const files = [
    ...IDENTITY_FILES,
    ...list('.').filter((name) => /^electron-builder.*\.yml$/.test(name)),
    ...list(IDENTITY_DIR).map((name) => `${IDENTITY_DIR}/${name}`),
  ].filter((rel) => fs.existsSync(path.join(rootDir, rel)));
  return files.flatMap((rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8').split('\n')
    .flatMap((line, i) => (OLD_NAME_RE.test(line) ? [`${rel}:${i + 1}: old app name`] : [])));
}

if (require.main === module) {
  const targetDir = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  const offenders = [...auditTree(targetDir), ...identityBrandOffenders(targetDir)];
  for (const line of brandWarnings(targetDir)) console.warn(`WARN ${line}`);
  if (offenders.length > 0) {
    console.error(`public-export-audit FAILED (${offenders.length} file(s)):`);
    for (const line of offenders) console.error(`  ${line}`);
    process.exit(1);
  }
  console.log(`public-export-audit OK (${targetDir})`);
}
