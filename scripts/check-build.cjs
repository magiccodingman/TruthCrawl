#!/usr/bin/env node
'use strict';

// Run after `npm run build`. Every generated runtime artifact must be committed,
// so CI catches stale bundles as well as unexpected new files or license files.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const directory = 'pack/extension/seoTools';

for (const args of [
  ['diff', '--exit-code', 'HEAD', '--', directory],
  ['ls-files', '--others', '--exclude-standard', '--', directory]
]) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.error || result.status !== 0 || (args[0] === 'ls-files' && result.stdout.trim())) {
    process.stderr.write(result.stderr || '');
    process.stderr.write(result.stdout || '');
    console.error('Generated extension artifacts differ from the committed snapshot. Run npm run build in pack/, review the output, and commit it with the source changes.');
    process.exit(1);
  }
}
console.log('Generated extension artifacts match the committed snapshot.');
