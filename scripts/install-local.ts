#!/usr/bin/env bun
import { chmodSync, existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binSrc = join(repoDir, "bin", "nu3");
const localBinDir = join(homedir(), ".local", "bin");
const binDest = join(localBinDir, "nu3");

chmodSync(binSrc, 0o755);
mkdirSync(localBinDir, { recursive: true });
try {
  lstatSync(binDest);
  unlinkSync(binDest);
} catch {
  // Does not exist yet
}
symlinkSync(binSrc, binDest);
console.log(`Installed nu3 -> ${binDest} (target: ${binSrc})`);
if (!existsSync(binDest)) {
  process.exit(1);
}
