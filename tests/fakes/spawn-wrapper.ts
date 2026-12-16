// Cross-platform fake CLI executable wrapper for deterministic wire-frame replay tests.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface FakeBinary {
  dir: string;
  binaryPath: string;
  cleanup: () => void;
}

/** Create an executable shim (`.cmd` on Windows, POSIX shell script elsewhere) invoking `bun <scriptPath> "$@"`. */
export function createFakeBinary(name: string, scriptPath: string): FakeBinary {
  const dir = mkdtempSync(join(tmpdir(), `geode-fake-${name}-`));
  const bunPath = process.execPath;
  if (process.platform === 'win32') {
    const binaryPath = join(dir, `${name}.cmd`);
    writeFileSync(binaryPath, `@echo off\r\n"${bunPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return {
      dir,
      binaryPath,
      cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} },
    };
  }
  const binaryPath = join(dir, name);
  writeFileSync(binaryPath, `#!/usr/bin/env bash\nexec "${bunPath}" "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(binaryPath, 0o755);
  return {
    dir,
    binaryPath,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}
