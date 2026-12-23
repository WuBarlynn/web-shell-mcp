import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export interface Config {
  port: number;
  token: string;
}

const DEFAULT_PORT = 47653;
const MIN_TOKEN_LENGTH = 16;

function configDir(): string {
  return path.join(os.homedir(), '.web-shell-mcp');
}

function validate(raw: any, file: string): Config {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`config file ${file} must contain a JSON object with "port" and "token". Fix it or move it away; a new token is only generated when the file does not exist.`);
  }
  const port = raw.port;
  const token = raw.token;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`config file ${file} has an invalid "port" (${JSON.stringify(port)}); expected an integer 1-65535.`);
  }
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`config file ${file} has an invalid "token"; expected a string of at least ${MIN_TOKEN_LENGTH} characters.`);
  }
  return { port, token };
}

function freshConfig(): Config {
  return { port: DEFAULT_PORT, token: crypto.randomBytes(24).toString('hex') };
}

/**
 * Load the local pairing config.
 *
 * - missing file: create it (mode 0700 dir / 0600 file), tolerating a concurrent
 *   first creation by another server process;
 * - unreadable, corrupt or invalid file: fail loudly instead of silently
 *   minting a new token (which would invalidate the user's pairing).
 */
export function loadConfig(): { config: Config; path: string } {
  const dir = configDir();
  const file = path.join(dir, 'config.json');

  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e: any) {
    if (e?.code !== 'ENOENT') {
      throw new Error(`cannot read ${file}: ${e?.message || e}`);
    }
    return { config: createConfig(dir, file), path: file };
  }

  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch (e: any) {
    throw new Error(`config file ${file} is not valid JSON (${e?.message || e}). Fix it or move it away; the token will not be regenerated automatically.`);
  }
  return { config: validate(raw, file), path: file };
}

function createConfig(dir: string, file: string): Config {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config = freshConfig();
  const body = JSON.stringify(config, null, 2) + '\n';
  try {
    fs.writeFileSync(file, body, { mode: 0o600, flag: 'wx' });
    return config;
  } catch (e: any) {
    if (e?.code !== 'EEXIST') throw e;
    // Another process won the race: use what it wrote.
    const text = fs.readFileSync(file, 'utf8');
    try {
      return validate(JSON.parse(text), file);
    } catch (inner: any) {
      throw new Error(`another process created ${file} while starting, but it is not usable: ${inner?.message || inner}`);
    }
  }
}
