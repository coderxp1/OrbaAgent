// No-elevation gate for the native layer and its scripts
// (COMPUTER-USE-DESIGN.md §8). The bridge runs at the signed-in
// user's integrity level; there must be no API, verb or script step
// anywhere in this tree that raises it. The banned tokens below are
// banned OUTRIGHT in these files — not "allowed with a comment" —
// so the gate cannot be talked around. Detecting that a TARGET
// process runs at a higher integrity level (TokenElevation queries)
// is the opposite operation and is not banned.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BANNED = [
  'runas',                          // the shell admin verb / runas.exe
  'ShellExecute',                   // includes its W/Ex forms
  'AuthorizationExecuteWithPrivileges',
  'Verb RunAs',                     // PowerShell Start-Process elevation
  'psexec',
  'sudo',
];

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'build' || entry.name === 'node_modules') continue;
      yield* walk(full);
    } else if (/\.(cc|h|ps1|gyp|json)$/.test(entry.name) && !entry.name.endsWith('.test.cjs')) {
      yield full;
    }
  }
}

test('native layer: no elevation surface anywhere in sources or scripts', () => {
  const root = path.join(__dirname, '..');
  const offenders = [];
  for (const file of walk(root)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const token of BANNED) {
        if (line.includes(token)) {
          offenders.push(path.relative(root, file) + ':' + (i + 1) + ' names ' + token);
        }
      }
    });
  }
  assert.deepEqual(offenders, []);
});
