import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const read = (name) => readFile(new URL(name, root), 'utf8');

// Collect the keys declared directly under the top-level `inputs:` mapping
// (two-space indent) without needing a YAML dependency.
function actionInputs(yaml) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^inputs:\s*$/.test(l));
  assert.notEqual(start, -1, 'action.yml declares inputs');
  const keys = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const m = /^ {2}([\w-]+):\s*$/.exec(line);
    if (m) keys.push(m[1]);
  }
  return keys;
}

function inputBlock(yaml, name) {
  const m = new RegExp(`^ {2}${name}:[ \\t]*\\n((?: {4}.*\\n?)*)`, 'm').exec(yaml);
  return m ? m[1] : '';
}

test('action.yml is a composite action exposing the documented inputs', async () => {
  const yaml = await read('action.yml');
  assert.match(yaml, /^\s+using:\s*composite\s*$/m);
  assert.match(yaml, /node "\$\{\{ github\.action_path \}\}\/bin\/linkrot-patrol\.js"/);
  const inputs = actionInputs(yaml);
  for (const name of [
    'path', 'format', 'offline', 'social', 'sitemap', 'strict', 'only-failures',
    'base-url', 'public-dir', 'ignore', 'ignore-url', 'config', 'args',
  ]) {
    assert.ok(inputs.includes(name), `missing input ${name}`);
    assert.match(inputBlock(yaml, name), /description:/, `input ${name} has a description`);
  }
  assert.match(inputBlock(yaml, 'path'), /default:\s*\.\s*$/m);
  assert.match(inputBlock(yaml, 'format'), /default:\s*github\s*$/m);
  assert.match(inputBlock(yaml, 'only-failures'), /default:\s*'true'\s*$/m);
});

test('action.yml passes inputs through env, not inline script interpolation', async () => {
  const yaml = await read('action.yml');
  const script = yaml.slice(yaml.indexOf('run: |'));
  assert.doesNotMatch(script, /\$\{\{\s*inputs\./);
});

test('package.json is ready to publish without factory files', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.ok(Array.isArray(pkg.files));
  for (const entry of ['bin', 'src', 'README.md', 'LICENSE']) assert.ok(pkg.files.includes(entry), entry);
  for (const entry of ['factory.yml', '.factory', 'test', 'AGENTS.md']) {
    assert.ok(!pkg.files.includes(entry), `${entry} must not be published`);
  }
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
  assert.match(pkg.repository.url, /github\.com\/mcroydon\/linkrot-patrol/);
  assert.ok(pkg.homepage);
  assert.ok(pkg.bugs?.url);
  assert.ok(pkg.keywords.length > 0);
  assert.equal(pkg.bin['linkrot-patrol'], 'bin/linkrot-patrol.js');
});
