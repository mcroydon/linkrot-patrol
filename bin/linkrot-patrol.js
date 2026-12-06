#!/usr/bin/env node
import { runCli } from '../src/cli.js';

runCli(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => {
    process.stderr.write(`linkrot-patrol: ${err?.stack ?? err}\n`);
    process.exitCode = 2;
  },
);
