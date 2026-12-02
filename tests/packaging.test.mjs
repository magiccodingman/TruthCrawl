import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../', import.meta.url));
const extension = path.join(root, 'pack', 'extension');
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const require = createRequire(import.meta.url);

test('extension is opt-in and only requests activation and isolated injection privileges', async () => {
  const manifest = await readJson(path.join(extension, 'manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'scripting']);
  assert.equal(manifest.host_permissions?.length ?? 0, 0, 'no blanket site access');
  assert.equal(manifest.content_scripts?.length ?? 0, 0, 'no automatic scan on ordinary page visits');
  assert.equal(manifest.web_accessible_resources?.length ?? 0, 0, 'pages cannot import the scanner');
  assert.equal(manifest.minimum_chrome_version, '120');
  for (const resource of [manifest.action.default_popup, manifest.action.default_icon]) {
    assert.equal(typeof resource, 'string');
    assert.equal(path.resolve(extension, resource).startsWith(extension + path.sep), true);
    await access(path.join(extension, resource));
  }
  await access(path.join(extension, 'seoTools', 'sayouSeoExtension.js'));
});

test('one supported native-JavaScript toolchain agrees with the packaged browser floor', async () => {
  const manifest = await readJson(path.join(extension, 'manifest.json'));
  const pkg = await readJson(path.join(root, 'pack', 'package.json'));
  const lock = await readJson(path.join(root, 'pack', 'package-lock.json'));
  const config = require('../pack/webpack.config.js');
  assert.equal(pkg.engines.node, '>=24');
  assert.equal(pkg.license, 'AGPL-3.0-only');
  assert.equal(pkg.private, true);
  assert.equal(config.target, `browserslist:chrome >= ${manifest.minimum_chrome_version}`);
  assert.equal(config.output.path, path.join(extension, 'seoTools'));
  assert.equal(config.output.clean, true);
  assert.equal(config.output.filename, 'sayouSeoExtension.js');
  assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
  for (const [name, version] of Object.entries(pkg.devDependencies)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} has a stable exact version`);
    assert.equal(lock.packages[`node_modules/${name}`].version, version);
  }
  assert.equal(Object.keys(pkg.devDependencies).some(name => name.includes('babel')), false);
  await assert.rejects(access(path.join(extension, 'sayouSeoExtension.js')), { code: 'ENOENT' });
});
