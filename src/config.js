// `.linkrotpatrol.json` config file loading, validation, and merging with CLI
// options. Zero dependencies: uses only Node's standard library.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const CONFIG_FILENAME = '.linkrotpatrol.json';

const FORMATS = ['text', 'json', 'markdown', 'github', 'sarif'];
const ARRAY_KEYS = ['ignore', 'ignorePatterns'];

const isStringArray = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string');
const isBoolean = (v) => typeof v === 'boolean';

// key -> [predicate, human-readable expectation]
const SCHEMA = {
  ignore: [isStringArray, 'an array of strings'],
  ignorePatterns: [isStringArray, 'an array of strings'],
  extensions: [isStringArray, 'an array of strings'],
  baseUrl: [(v) => typeof v === 'string', 'a string'],
  publicDir: [(v) => (typeof v === 'string' && v.trim() !== '')
    || (isStringArray(v) && v.every((s) => s.trim() !== '')), 'a non-empty string or an array of non-empty strings'],
  timeoutMs: [(v) => typeof v === 'number' && Number.isFinite(v) && v > 0, 'a positive number'],
  maxConcurrency: [(v) => Number.isInteger(v) && v > 0, 'a positive integer'],
  strict: [isBoolean, 'a boolean'],
  social: [isBoolean, 'a boolean'],
  feeds: [isBoolean, 'a boolean'],
  offline: [isBoolean, 'a boolean'],
  format: [(v) => FORMATS.includes(v), `one of ${FORMATS.map((f) => `"${f}"`).join(', ')}`],
  onlyFailures: [isBoolean, 'a boolean'],
  checkRedirects: [isBoolean, 'a boolean'],
  checkFragments: [isBoolean, 'a boolean'],
  cache: [(v) => typeof v === 'string' && v.trim() !== '', 'a non-empty string'],
  cacheTtl: [(v) => Number.isInteger(v) && v > 0, 'a positive integer'],
  acceptStatus: [(v) => Array.isArray(v) && v.every((n) => Number.isInteger(n) && n >= 100 && n <= 999),
    'an array of integer HTTP status codes from 100 to 999'],
};

/**
 * Validate a parsed config object, returning a shallow copy containing only
 * known keys. Throws a descriptive `Error` (prefixed with `source`) otherwise.
 */
export function validateConfig(config, source = 'config') {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${source}: expected a JSON object at the top level`);
  }
  const out = {};
  for (const [key, value] of Object.entries(config)) {
    if (!Object.hasOwn(SCHEMA, key)) {
      throw new Error(`${source}: unknown option "${key}" (expected one of ${Object.keys(SCHEMA).join(', ')})`);
    }
    const [check, expected] = SCHEMA[key];
    if (!check(value)) {
      throw new Error(`${source}: "${key}" must be ${expected}, got ${JSON.stringify(value)}`);
    }
    out[key] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}

/**
 * Load `.linkrotpatrol.json` from `rootDir`, or `configPath` when given
 * (relative paths resolve against `rootDir`). Resolves to `{}` when the default
 * file does not exist; a missing explicit `configPath` is an error.
 */
export async function loadConfig(rootDir = '.', configPath) {
  const explicit = configPath !== undefined && configPath !== null;
  const file = path.resolve(rootDir, explicit ? configPath : CONFIG_FILENAME);
  let source;
  try {
    source = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' && !explicit) return {};
    if (err.code === 'ENOENT') throw new Error(`${file}: config file not found`);
    throw new Error(`${file}: cannot read config file: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(source.replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`${file}: invalid JSON: ${err.message}`);
  }
  return validateConfig(parsed, file);
}

/**
 * Merge file config with parsed CLI options. Scalar keys named in
 * `explicitFlags` (a Set or array of option keys the user actually passed) take
 * the CLI value; otherwise the config file value wins over CLI defaults.
 * `ignore` and `ignorePatterns` are combined (file first) and deduplicated.
 */
export function mergeConfig(fileConfig = {}, cliOpts = {}, explicitFlags = []) {
  const explicit = new Set(explicitFlags);
  const merged = { ...cliOpts };
  for (const [key, value] of Object.entries(fileConfig ?? {})) {
    if (ARRAY_KEYS.includes(key)) continue;
    if (!explicit.has(key)) merged[key] = Array.isArray(value) ? [...value] : value;
  }
  for (const key of ARRAY_KEYS) {
    const fromFile = fileConfig?.[key];
    const fromCli = cliOpts[key];
    if (fromFile === undefined && fromCli === undefined) continue;
    merged[key] = [...new Set([...(fromFile ?? []), ...(fromCli ?? [])])];
  }
  return merged;
}
