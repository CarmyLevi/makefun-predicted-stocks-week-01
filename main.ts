// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, stdlib only).
//
// The make.fun grading sandbox is network-isolated and takes no secrets:
// this program's whole job is to copy the bind receipt PREDICTED.json from
// the repository root (/bot in the sandbox) to /output/PREDICTED.json,
// byte for byte. The live trading bot (bot/bot.mjs) runs on the entrant's
// own machine; nothing here trades.
//
// MAKEFUN_BOT_DIR / MAKEFUN_OUTPUT_DIR override the directories for local
// testing. If /bot/PREDICTED.json is absent (a local checkout), the copy
// next to this file is used instead; in the sandbox /bot always wins.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BIND_BYTES = 16384;

function resolveSource(): string {
  const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const inBot: string = join(botDir, 'PREDICTED.json');
  if (existsSync(inBot)) return inBot;
  const besideEntrypoint: string = join(dirname(fileURLToPath(import.meta.url)), 'PREDICTED.json');
  if (existsSync(besideEntrypoint)) return besideEntrypoint;
  return inBot; // let the read below produce the real error
}

function main(): void {
  const source: string = resolveSource();
  const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

  let raw: Buffer;
  try {
    raw = readFileSync(source);
  } catch (err) {
    console.error(`PREDICTED.json could not be read from ${source}: ${(err as Error).message}`);
    process.exit(1);
  }
  if (raw.length === 0 || raw.length > MAX_BIND_BYTES) {
    console.error(`PREDICTED.json is ${raw.length} bytes; expected 1..${MAX_BIND_BYTES}`);
    process.exit(1);
  }
  try {
    JSON.parse(raw.toString('utf8'));
  } catch (err) {
    console.error(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
    process.exit(1);
  }

  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'PREDICTED.json'), raw);
  console.log(`copied PREDICTED.json (${raw.length} bytes) to ${join(outputDir, 'PREDICTED.json')}`);
}

main();
