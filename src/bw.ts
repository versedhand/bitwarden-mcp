/**
 * Bitwarden CLI wrapper with session management and timeouts.
 *
 * Fixes the two bugs in the official @bitwarden/mcp-server:
 * 1. No timeout on `bw` spawn — hangs forever if session expires
 * 2. No stdin close — `bw` prompts for password on stdin, which never comes
 *
 * Session lifecycle:
 * - On first command, unlock vault and cache session token
 * - Before each command, verify session is still valid
 * - If session expired, re-unlock automatically
 * - All spawns have a 30-second timeout and stdin closed immediately
 */

import { spawn } from 'node:child_process';

const COMMAND_TIMEOUT_MS = 30_000;
const SESSION_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

let cachedSession: string | null = null;
let lastSessionCheck = 0;

function getEnvOrDie(name: string): string {
  const val = process.env[name];
  if (!val) throw new Error(`Missing required env var: ${name}`);
  return val;
}

/**
 * Spawn `bw` with timeout and stdin closed.
 */
function execBw(args: string[], session?: string): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    if (session) env.BW_SESSION = session;

    const child = spawn('bw', args, {
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Close stdin immediately — prevents password prompt hang
    child.stdin.end();

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`bw command timed out after ${COMMAND_TIMEOUT_MS / 1000}s: bw ${args.join(' ')}`));
    }, COMMAND_TIMEOUT_MS);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to spawn bw: ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code: code ?? 1 });
    });
  });
}

/**
 * Ensure we're logged in and have a valid session.
 */
async function ensureSession(): Promise<string> {
  const now = Date.now();

  // If we have a cached session and checked recently, use it
  if (cachedSession && (now - lastSessionCheck) < SESSION_CHECK_INTERVAL_MS) {
    return cachedSession;
  }

  // Verify cached session is still valid
  if (cachedSession) {
    try {
      const result = await execBw(['status'], cachedSession);
      if (result.code === 0) {
        const status = JSON.parse(result.stdout);
        if (status.status === 'unlocked') {
          lastSessionCheck = now;
          return cachedSession;
        }
      }
    } catch {
      // Session invalid, will re-unlock below
    }
  }

  // Need to (re)authenticate
  // Support two modes: API key auth (BW_CLIENTID + BW_CLIENTSECRET + BW_MASTER_PASSWORD)
  // or session-only auth (BW_SESSION pre-set externally, e.g. by `bw unlock`)
  const presetSession = process.env.BW_SESSION;
  const clientId = process.env.BW_CLIENTID;
  const clientSecret = process.env.BW_CLIENTSECRET;
  const masterPassword = process.env.BW_MASTER_PASSWORD;

  if (clientId && clientSecret && masterPassword) {
    // Full API key auth path
    const loginCheck = await execBw(['login', '--apikey', '--check']);
    if (loginCheck.code !== 0) {
      const env = { ...process.env, BW_CLIENTID: clientId, BW_CLIENTSECRET: clientSecret };
      const loginResult = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
        const child = spawn('bw', ['login', '--apikey'], {
          env,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child.stdin.end();
        let stdout = '', stderr = '';
        child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
        const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Login timed out')); }, COMMAND_TIMEOUT_MS);
        child.on('error', (e) => { clearTimeout(t); reject(e); });
        child.on('close', (c) => { clearTimeout(t); resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code: c ?? 1 }); });
      });

      if (loginResult.code !== 0 && !loginResult.stderr.includes('already logged in')) {
        throw new Error(`BW login failed: ${loginResult.stderr}`);
      }
    }

    // Unlock
    const unlockResult = await execBw(['unlock', masterPassword, '--raw']);
    if (unlockResult.code !== 0) {
      throw new Error(`BW unlock failed: ${unlockResult.stderr}`);
    }

    cachedSession = unlockResult.stdout;
  } else if (presetSession) {
    // Session-only mode: verify the pre-set session works
    const verifyResult = await execBw(['status'], presetSession);
    if (verifyResult.code === 0) {
      const status = JSON.parse(verifyResult.stdout);
      if (status.status === 'unlocked') {
        cachedSession = presetSession;
      } else {
        throw new Error(`BW_SESSION provided but vault is ${status.status}. Run 'bw unlock' and update BW_SESSION.`);
      }
    } else {
      throw new Error('BW_SESSION provided but invalid. Run \'bw unlock\' and update BW_SESSION.');
    }
  } else {
    throw new Error('Bitwarden auth not configured. Set either BW_CLIENTID+BW_CLIENTSECRET+BW_MASTER_PASSWORD, or BW_SESSION.');
  }

  lastSessionCheck = now;

  // Sync in background (don't wait)
  execBw(['sync'], cachedSession).catch(() => {});

  console.error('[INFO][bitwarden-mcp] Session established');
  return cachedSession;
}

/**
 * Execute a bw command with automatic session management.
 * Returns parsed JSON if the output is JSON, raw string otherwise.
 */
export async function bwCommand(command: string, args: string[] = []): Promise<string> {
  const session = await ensureSession();
  const result = await execBw([command, ...args], session);

  if (result.code !== 0) {
    // Session might have expired between check and command
    if (result.stderr.includes('not logged in') || result.stderr.includes('vault is locked')) {
      // Force re-auth
      cachedSession = null;
      lastSessionCheck = 0;
      const newSession = await ensureSession();
      const retry = await execBw([command, ...args], newSession);
      if (retry.code !== 0) {
        throw new Error(`bw ${command} failed: ${retry.stderr || `exit code ${retry.code}`}`);
      }
      return retry.stdout;
    }
    throw new Error(`bw ${command} failed: ${result.stderr || `exit code ${result.code}`}`);
  }

  return result.stdout;
}

/**
 * Execute a bw command and parse the JSON output.
 */
export async function bwJson<T = any>(command: string, args: string[] = []): Promise<T> {
  const output = await bwCommand(command, args);
  try {
    return JSON.parse(output);
  } catch {
    throw new Error(`bw ${command} returned non-JSON: ${output.slice(0, 200)}`);
  }
}

export async function bwSync(): Promise<void> {
  const session = await ensureSession();
  await execBw(['sync'], session);
}
