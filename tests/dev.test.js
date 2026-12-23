// The developer commands' own logic (dev.mjs): version steps and edits. Run: node tests/dev.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
import('../dev.mjs').then(({ nextVersion, setVersion, COMMANDS, help }) => {
  assert.deepStrictEqual(['patch', 'minor', 'major', '2.20.0'].map(w => nextVersion('2.13.4', w)), ['2.13.5', '2.14.0', '3.0.0', '2.20.0']);
  for (const w of ['2.13.4', '2.13.3', '1.99.99', '2.9.0', 'v3.0.0', '3.0', 'pach', '']) assert.throws(() => nextVersion('2.13.4', w), undefined, w);
  const form = v => `version = "${v}"`;
  assert.strictEqual(setVersion('a\nversion = "1.0.0"\r\nb', '1.0.0', '1.0.1', form), 'a\nversion = "1.0.1"\r\nb');
  assert.throws(() => setVersion('version = "1.0.0"\nversion = "1.0.0"', '1.0.0', '1.0.1', form), /2 times/);
  // every command is in the help and in docs/DEVELOPMENT.md
  const readme = fs.readFileSync(path.join(__dirname, '..', 'docs', 'DEVELOPMENT.md'), 'utf8');
  for (const [n, c] of Object.entries(COMMANDS)) { assert.ok(help().includes(c[1]), n); assert.ok(readme.includes(`node dev.mjs ${n}`), `DEVELOPMENT.md: ${n}`); }
  console.log('dev: ok');
}).catch(e => { console.error(e); process.exit(1); });
