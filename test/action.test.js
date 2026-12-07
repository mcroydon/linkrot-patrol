// Drift tests between action.yml, its README documentation, and the CLI Options
// table. Pure file parsing: no network and no YAML dependency.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const read = (name) => readFile(new URL(name, root), 'utf8');

// Inputs that are not passed through as a single `${{ inputs.<name> }}` flag check.
const ENV_EXEMPT = new Set(['path', 'format', 'args']);

function actionInputs(yaml) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^inputs:\s*$/.test(l));
  assert.notEqual(start, -1, 'action.yml declares inputs');
  const names = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const m = /^ {2}([\w-]+):\s*$/.exec(line);
    if (m) names.push(m[1]);
  }
  return names;
}

function envBlock(yaml) {
  const start = yaml.search(/^ +env:\s*$/m);
  const end = yaml.search(/^ +run: \|/m);
  assert.ok(start !== -1 && end > start, 'action.yml has an env: block before run:');
  return yaml.slice(start, end);
}

function runScript(yaml) {
  const start = yaml.search(/^ +run: \|/m);
  assert.notEqual(start, -1, 'action.yml has a run: script');
  return yaml.slice(start);
}

// Maps input name -> env var name from lines like `LRP_X: ${{ inputs.name }}`.
function envVars(env) {
  const map = new Map();
  for (const m of env.matchAll(/^\s+(\w+):\s*\$\{\{\s*inputs\.([\w-]+)\s*\}\}\s*$/gm)) map.set(m[2], m[1]);
  return map;
}

function sectionTableRows(readme, heading) {
  const lines = readme.split(/\r?\n/);
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1, `README.md has a "${heading}" section`);
  const rows = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3} /.test(line)) break;
    if (line.startsWith('|')) rows.push(line);
  }
  return rows;
}

function firstCell(row) {
  return row.split(/(?<!\\)\|/)[1] ?? '';
}

function backticked(text) {
  return [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

test('every action input is documented in the README Action input table', async () => {
  const [yaml, readme] = await Promise.all([read('action.yml'), read('README.md')]);
  const rows = sectionTableRows(readme, '## GitHub Action');
  assert.match(rows[0] ?? '', /^\| Input \|/, 'Action input table header');
  const documented = new Set(rows.slice(2).flatMap((row) => backticked(firstCell(row))));
  const inputs = actionInputs(yaml);
  for (const name of inputs) assert.ok(documented.has(name), `input ${name} is not in the README Action table`);
  for (const name of documented) assert.ok(inputs.includes(name), `README documents unknown input ${name}`);
});

test('every action input is passed through env and used by the script', async () => {
  const yaml = await read('action.yml');
  const env = envBlock(yaml);
  const vars = envVars(env);
  const script = runScript(yaml);
  for (const name of actionInputs(yaml)) {
    if (!ENV_EXEMPT.has(name)) {
      assert.ok(env.includes(`\${{ inputs.${name} }}`), `input ${name} is not referenced in env:`);
    }
    const v = vars.get(name);
    assert.ok(v, `input ${name} has no env var`);
    assert.match(script, new RegExp(`\\$\\{?${v}\\b`), `env var ${v} (input ${name}) is unused in run:`);
  }
});

test('the run: script never interpolates inputs directly', async () => {
  const script = runScript(await read('action.yml'));
  assert.ok(!script.includes('${{ inputs.'), 'run: must read inputs from env, not ${{ inputs.* }}');
  assert.doesNotMatch(script, /\$\{\{\s*inputs\./);
});

test('boolean and value inputs map to the documented CLI flags', async () => {
  const [yaml, readme] = await Promise.all([read('action.yml'), read('README.md')]);
  const inputs = new Set(actionInputs(yaml));
  const vars = envVars(envBlock(yaml));
  const script = runScript(yaml);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const booleans = [];
  const valued = [];
  for (const row of sectionTableRows(readme, '### Options').slice(2)) {
    const m = /^\s*`--([\w-]+)( <[^`]+>)?`\s*$/.exec(firstCell(row));
    if (!m || !inputs.has(m[1])) continue;
    (m[2] ? valued : booleans).push(m[1]);
  }
  for (const name of ['offline', 'social', 'sitemap', 'strict', 'only-failures', 'feeds', 'check-redirects']) {
    assert.ok(booleans.includes(name), `expected boolean option --${name} with a matching input`);
  }
  for (const name of booleans) {
    const v = vars.get(name);
    assert.match(script, new RegExp(`if is_true "\\$${v}"; then cli\\+=\\(--${esc(name)}\\); fi`),
      `input ${name} should map to --${name}`);
  }

  // Scalar value inputs: `--flag "$(trim "$VAR")"`. format and the repeatable list inputs are handled specially.
  const repeatable = ['ignore', 'ignore-url', 'accept-status'];
  for (const name of repeatable) {
    assert.ok(valued.includes(name), `expected repeatable option --${name} with a matching input`);
    assert.ok(script.includes(`cli+=(--${name} "$item")`), `input ${name} should map to repeated --${name}`);
  }
  const scalar = valued.filter((n) => n !== 'format' && !repeatable.includes(n));
  for (const name of ['base-url', 'public-dir', 'config', 'cache', 'cache-ttl', 'max-concurrency']) {
    assert.ok(scalar.includes(name), `expected value option --${name} with a matching input`);
  }
  for (const name of scalar) {
    const v = vars.get(name);
    assert.ok(script.includes(`cli+=(--${name} "$(trim "$${v}")")`), `input ${name} should map to --${name} <value>`);
  }
});

test('new inputs have the expected defaults', async () => {
  const yaml = await read('action.yml');
  const block = (name) => new RegExp(`^ {2}${name}:[ \\t]*\\n((?: {4}.*\\n?)*)`, 'm').exec(yaml)?.[1] ?? '';
  for (const name of ['feeds', 'check-redirects']) assert.match(block(name), /default:\s*'false'\s*$/m, name);
  for (const name of ['cache', 'cache-ttl', 'max-concurrency']) assert.match(block(name), /default:\s*''\s*$/m, name);
});

test('the README args example does not use a flag that has its own input', async () => {
  const [yaml, readme] = await Promise.all([read('action.yml'), read('README.md')]);
  const inputs = new Set(actionInputs(yaml));
  const argsRow = sectionTableRows(readme, '## GitHub Action').find((r) => firstCell(r).includes('`args`'));
  assert.ok(argsRow, 'README documents the args input');
  for (const flag of argsRow.matchAll(/--([\w-]+)/g)) {
    assert.ok(!inputs.has(flag[1]), `args example uses --${flag[1]}, which has a dedicated input`);
  }
});
