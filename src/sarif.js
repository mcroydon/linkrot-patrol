// SARIF 2.1.0 reporter for `{ file, line, target, status, reason }` findings,
// for GitHub Code Scanning and other SARIF-consuming tools.

import { groupByFile } from './report.js';

const RULES = [
  {
    id: 'linkrot/broken-link',
    name: 'BrokenLink',
    shortDescription: { text: 'Broken link' },
    fullDescription: { text: 'A link target could not be resolved or returned an error.' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'linkrot/link-warning',
    name: 'LinkWarning',
    shortDescription: { text: 'Link warning' },
    fullDescription: { text: 'A link or tag looks suspicious (for example a redirect or missing metadata).' },
    defaultConfiguration: { level: 'warning' },
  },
];
const BY_STATUS = {
  broken: { level: 'error', ruleIndex: 0 },
  warning: { level: 'warning', ruleIndex: 1 },
};

/**
 * SARIF 2.1.0 log with one run. Only `broken` and `warning` findings become
 * results; `onlyFailures` is accepted for parity. Options: `toolVersion`.
 */
export function formatSarif(findings = [], { toolVersion } = {}) {
  const problems = findings.filter((f) => Object.hasOwn(BY_STATUS, f?.status));
  const results = [];
  for (const items of groupByFile(problems).values()) {
    for (const f of items) {
      const { level, ruleIndex } = BY_STATUS[f.status];
      const target = oneLine(f.target);
      const text = f.reason ? `${target}: ${oneLine(f.reason)}` : target;
      const physicalLocation = {
        artifactLocation: { uri: encodeURI(String(f.file ?? '(unknown)').replace(/\\/g, '/')), uriBaseId: '%SRCROOT%' },
      };
      if (Number.isInteger(f.line) && f.line >= 1) physicalLocation.region = { startLine: f.line };
      results.push({ ruleId: RULES[ruleIndex].id, ruleIndex, level, message: { text }, locations: [{ physicalLocation }] });
    }
  }
  const driver = { name: 'linkrot-patrol' };
  if (toolVersion) driver.version = String(toolVersion);
  driver.rules = RULES;
  const log = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{ tool: { driver }, results }],
  };
  return JSON.stringify(log, null, 2) + '\n';
}

const oneLine = (s) => String(s ?? '').replace(/\s*[\r\n]+\s*/g, ' ');
