import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export interface Config {
  port: number;
  token: string;
}

export function loadConfig(): { config: Config; path: string } {
  const dir = path.join(os.homedir(), '.web-shell-mcp');
  const file = path.join(dir, 'config.json');
  let raw: any = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  let changed = false;
  if (!raw || typeof raw !== 'object') raw = {};
  if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
    raw.port = 47653;
    changed = true;
  }
  if (typeof raw.token !== 'string' || raw.token.length < 16) {
    raw.token = crypto.randomBytes(24).toString('hex');
    changed = true;
  }
  if (changed) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ port: raw.port, token: raw.token }, null, 2) + '\n', { mode: 0o600 });
  }
  return { config: { port: raw.port, token: raw.token }, path: file };
}
