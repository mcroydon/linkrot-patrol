import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CONFIG_FILENAME, loadConfig, mergeConfig, validateConfig } from '../src/config.js';

async function fixture(t, files = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const FULL = {
  ignore: ['dist'],
  ignorePatterns: ['*.draft.md'],
  extensions: ['.md', '.html'],
  baseUrl: 'https://example.com',
  timeoutMs: 2500,
  strict: true,
  social: true,
  offline: false,
  format: 'json',
  onlyFailures: true,
  publicDir: ['public', 'static'],
};

test('publicDir accepts a string or string[] and CLI --public-dir overrides it', () => {
  assert.deepEqual(validateConfig({ publicDir: 'public' }), { publicDir: 'public' });
  assert.deepEqual(validateConfig({ publicDir: ['public', 'static'] }), { publicDir: ['public', 'static'] });
  for (const bad of ['', '  ', [''], [1], 3, null]) {
    assert.throws(() => validateConfig({ publicDir: bad }), /"publicDir" must be a non-empty string or an array/);
  }
  assert.deepEqual(mergeConfig({ publicDir: 'public' }, { publicDir: undefined }).publicDir, 'public');
  assert.deepEqual(mergeConfig({ publicDir: 'public' }, { publicDir: ['assets'] }, ['publicDir']).publicDir, ['assets']);
});

test('loadConfig returns {} when the default config file is absent', async (t) => {
  const dir = await fixture(t);
  assert.deepEqual(await loadConfig(dir), {});
});

test('loadConfig reads every supported key from .linkrotpatrol.json', async (t) => {
  const dir = await fixture(t, { [CONFIG_FILENAME]: FULL });
  assert.deepEqual(await loadConfig(dir), FULL);
});

test('loadConfig accepts an empty object and a UTF-8 BOM', async (t) => {
  const dir = await fixture(t, { [CONFIG_FILENAME]: '﻿{ "strict": true }\n' });
  assert.deepEqual(await loadConfig(dir), { strict: true });
  const empty = await fixture(t, { [CONFIG_FILENAME]: '{}' });
  assert.deepEqual(await loadConfig(empty), {});
});

test('loadConfig honors an explicit configPath (relative to rootDir or absolute)', async (t) => {
  const dir = await fixture(t, {
    [CONFIG_FILENAME]: { strict: true },
    'conf/custom.json': { format: 'markdown' },
  });
  assert.deepEqual(await loadConfig(dir, 'conf/custom.json'), { format: 'markdown' });
  assert.deepEqual(await loadConfig(dir, path.join(dir, 'conf/custom.json')), { format: 'markdown' });
});

test('loadConfig throws when an explicit configPath does not exist', async (t) => {
  const dir = await fixture(t);
  await assert.rejects(loadConfig(dir, 'missing.json'), /missing\.json: config file not found/);
});

test('loadConfig throws a descriptive error on invalid JSON', async (t) => {
  const dir = await fixture(t, { [CONFIG_FILENAME]: '{ "strict": true, }' });
  await assert.rejects(loadConfig(dir), (err) => {
    assert.match(err.message, /\.linkrotpatrol\.json: invalid JSON/);
    return true;
  });
  const blank = await fixture(t, { [CONFIG_FILENAME]: '' });
  await assert.rejects(loadConfig(blank), /invalid JSON/);
});

test('loadConfig rejects non-object top-level values', async (t) => {
  for (const body of ['[]', 'null', '"text"', '42']) {
    const dir = await fixture(t, { [CONFIG_FILENAME]: body });
    await assert.rejects(loadConfig(dir), /expected a JSON object at the top level/, body);
  }
});

test('loadConfig rejects unreadable config paths (e.g. a directory)', async (t) => {
  const dir = await fixture(t, { [`${CONFIG_FILENAME}/inner.txt`]: 'x' });
  await assert.rejects(loadConfig(dir), /cannot read config file/);
});

test('validateConfig rejects invalid field types with the key name', () => {
  const cases = [
    [{ ignore: 'dist' }, /"ignore" must be an array of strings/],
    [{ ignore: ['ok', 3] }, /"ignore" must be an array of strings/],
    [{ ignorePatterns: [null] }, /"ignorePatterns" must be an array of strings/],
    [{ extensions: {} }, /"extensions" must be an array of strings/],
    [{ baseUrl: 1 }, /"baseUrl" must be a string/],
    [{ timeoutMs: 0 }, /"timeoutMs" must be a positive number/],
    [{ timeoutMs: -5 }, /"timeoutMs" must be a positive number/],
    [{ timeoutMs: '1000' }, /"timeoutMs" must be a positive number/],
    [{ maxConcurrency: 0 }, /"maxConcurrency" must be a positive integer/],
    [{ maxConcurrency: -1 }, /"maxConcurrency" must be a positive integer/],
    [{ maxConcurrency: 1.5 }, /"maxConcurrency" must be a positive integer/],
    [{ maxConcurrency: '3' }, /"maxConcurrency" must be a positive integer/],
    [{ strict: 'yes' }, /"strict" must be a boolean/],
    [{ social: 1 }, /"social" must be a boolean/],
    [{ offline: null }, /"offline" must be a boolean/],
    [{ onlyFailures: 'true' }, /"onlyFailures" must be a boolean/],
    [{ checkRedirects: 'yes' }, /"checkRedirects" must be a boolean/],
    [{ checkFragments: 'yes' }, /"checkFragments" must be a boolean/],
    [{ format: 'html' }, /"format" must be one of "text", "json", "markdown"/],
    [{ strcit: true }, /unknown option "strcit"/],
  ];
  for (const [config, pattern] of cases) {
    assert.throws(() => validateConfig(config, 'cfg'), pattern, JSON.stringify(config));
    assert.throws(() => validateConfig(config, 'cfg'), (err) => err.message.startsWith('cfg: '));
  }
});

test('checkFragments accepts a boolean and an explicit flag overrides it', () => {
  assert.deepEqual(validateConfig({ checkFragments: true }), { checkFragments: true });
  assert.equal(mergeConfig({ checkFragments: true }, { checkFragments: false }, []).checkFragments, true);
  assert.equal(mergeConfig({ checkFragments: false }, { checkFragments: true }, ['checkFragments']).checkFragments, true);
});

test('acceptStatus accepts integer status arrays and rejects strings or out-of-range codes', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-accept-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, CONFIG_FILENAME), JSON.stringify({ acceptStatus: [403, 999] }));
  assert.deepEqual(await loadConfig(dir), { acceptStatus: [403, 999] });
  await writeFile(path.join(dir, CONFIG_FILENAME), JSON.stringify({ acceptStatus: ['403'] }));
  await assert.rejects(loadConfig(dir), /"acceptStatus" must be an array of integer HTTP status codes from 100 to 999, got \["403"\]/);
  for (const bad of [403, [42], [1000], [403.5], [null]]) {
    assert.throws(() => validateConfig({ acceptStatus: bad }, 'cfg'), /^Error: cfg: "acceptStatus" must be/, JSON.stringify(bad));
  }
  assert.deepEqual(mergeConfig({ acceptStatus: [999] }, { acceptStatus: [403] }, ['acceptStatus']).acceptStatus, [403]);
  assert.deepEqual(mergeConfig({ acceptStatus: [999] }, { acceptStatus: undefined }, []).acceptStatus, [999]);
});

test('validateConfig accepts format "github"', () => {
  assert.deepEqual(validateConfig({ format: 'github' }), { format: 'github' });
});

test('validateConfig accepts format "sarif"', () => {
  assert.deepEqual(validateConfig({ format: 'sarif' }), { format: 'sarif' });
});

test('validateConfig copies arrays so callers cannot mutate the input', () => {
  const input = { ignore: ['a'] };
  const out = validateConfig(input);
  out.ignore.push('b');
  assert.deepEqual(input.ignore, ['a']);
});

test('mergeConfig: config file overrides CLI defaults when flags are not explicit', () => {
  const cli = { format: 'text', strict: false, offline: false, timeoutMs: undefined, dir: '.' };
  const merged = mergeConfig({ format: 'json', strict: true, timeoutMs: 500 }, cli, []);
  assert.deepEqual(merged, { format: 'json', strict: true, offline: false, timeoutMs: 500, dir: '.' });
});

test('mergeConfig: explicit CLI flags override config file values', () => {
  const cli = { format: 'markdown', strict: false, baseUrl: 'https://cli.example' };
  const file = { format: 'json', strict: true, baseUrl: 'https://file.example', social: true };
  const merged = mergeConfig(file, cli, new Set(['format', 'strict', 'baseUrl']));
  assert.deepEqual(merged, { format: 'markdown', strict: false, baseUrl: 'https://cli.example', social: true });
});

test('mergeConfig combines and deduplicates ignore and ignorePatterns', () => {
  const merged = mergeConfig(
    { ignore: ['dist', 'node_modules', 'dist'], ignorePatterns: ['*.tmp'] },
    { ignore: ['node_modules', '.git', 'vendor'], ignorePatterns: ['*.tmp', 'drafts/**'] },
    ['ignore', 'ignorePatterns'],
  );
  assert.deepEqual(merged.ignore, ['dist', 'node_modules', '.git', 'vendor']);
  assert.deepEqual(merged.ignorePatterns, ['*.tmp', 'drafts/**']);
});

test('mergeConfig handles array keys present on only one side', () => {
  assert.deepEqual(mergeConfig({ ignore: ['a'] }, {}), { ignore: ['a'] });
  assert.deepEqual(mergeConfig({}, { ignorePatterns: ['b', 'b'] }), { ignorePatterns: ['b'] });
  assert.deepEqual(mergeConfig({}, {}), {});
});

test('mergeConfig tolerates missing arguments and does not mutate inputs', () => {
  assert.deepEqual(mergeConfig(undefined, { format: 'text' }), { format: 'text' });
  assert.deepEqual(mergeConfig(null, undefined, undefined), {});
  const file = { ignore: ['x'], extensions: ['.md'] };
  const cli = { ignore: ['y'] };
  const merged = mergeConfig(file, cli);
  merged.ignore.push('z');
  merged.extensions.push('.html');
  assert.deepEqual(file, { ignore: ['x'], extensions: ['.md'] });
  assert.deepEqual(cli, { ignore: ['y'] });
});

test('loadConfig + mergeConfig end to end', async (t) => {
  const dir = await fixture(t, { [CONFIG_FILENAME]: { ignore: ['build'], offline: true, format: 'json' } });
  const merged = mergeConfig(await loadConfig(dir), { ignore: ['.git'], offline: false, format: 'text' }, ['format']);
  assert.deepEqual(merged, { ignore: ['build', '.git'], offline: true, format: 'text' });
});
