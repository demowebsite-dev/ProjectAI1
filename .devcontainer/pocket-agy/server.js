#!/usr/bin/env node
'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { WebSocketServer } = require('ws');
const multer = require('multer');
const QRCode = require('qrcode');
const { Client: SSHClient } = require('ssh2');
const { MediaJobQueue, execFileAsync } = require('./lib/jobs');
const { ChunkedUploadStore } = require('./lib/uploads');
const { ChatRunManager, parseCliConversationsList } = require('./lib/chat_runs');
const { ProfileStore } = require('./lib/profiles');

const SERVER_VERSION = '0.1.2-cs';
const IS_CODESPACES = process.env.CODESPACES === 'true' || Boolean(process.env.CODESPACE_NAME);
const CODESPACE_NAME = process.env.CODESPACE_NAME || null;
const CODESPACE_REPO = process.env.GITHUB_REPOSITORY || null;
const FREE_STORAGE_QUOTA_BYTES = 15 * 1024 * 1024 * 1024;
const FREE_CORE_HOURS_MONTH = 120;

// --- CLI Args & Config ---
const args = process.argv.slice(2);
const modeArg = args.find((a) => a.startsWith('--mode='));
const INITIAL_MODE = modeArg ? modeArg.split('=')[1] : (process.env.POCKET_MODE || 'local');
const PORT = parseInt(process.env.PORT || '4500', 10);
const HOST = process.env.HOST || '0.0.0.0';

const HOME_DIR = os.homedir();
const DEFAULT_WORKSPACE = (process.env.CODESPACE_VSCODE_FOLDER && fs.existsSync(process.env.CODESPACE_VSCODE_FOLDER))
  ? process.env.CODESPACE_VSCODE_FOLDER
  : path.join(HOME_DIR, 'workspace');
const WORKSPACE_ROOT = path.resolve(process.env.WORKSPACE_ROOT || DEFAULT_WORKSPACE);
const UPLOADS_DIR = path.join(WORKSPACE_ROOT, 'uploads');
const DATA_DIR = path.join(HOME_DIR, '.pocket-agy');
const TOKEN_FILE = path.join(DATA_DIR, 'access_token');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const CHUNKS_DIR = path.join(DATA_DIR, 'chunks');

for (const dir of [WORKSPACE_ROOT, UPLOADS_DIR, DATA_DIR, CHUNKS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// Dynamic token getter so rotation works immediately without restarting server
let runtimeToken = process.env.POCKET_TOKEN !== undefined
  ? process.env.POCKET_TOKEN
  : (fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, 'utf8').trim() : '');

function getCurrentToken() {
  return runtimeToken || '';
}

function setRuntimeToken(tok) {
  runtimeToken = tok;
  fs.writeFileSync(TOKEN_FILE, tok + '\n', { mode: 0o600 });
}

// --- Helpers ---
function shQuote(str) {
  return "'" + String(str).replace(/'/g, "'\\''") + "'";
}

function safeJoin(root, relPath = '') {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(root, clean);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    const err = new Error('Path escapes workspace root');
    err.status = 400;
    throw err;
  }
  return resolved;
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\-()+ ]+/g, '_').trim();
  return base || `upload_${Date.now()}`;
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function dirSizeBytes(dir) {
  let total = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const d of entries) {
      const full = path.join(dir, d.name);
      try {
        if (d.isDirectory()) total += dirSizeBytes(full);
        else total += fs.statSync(full).size;
      } catch {}
    }
  } catch {}
  return total;
}

function parseSshCommand(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('SSH command is empty');
  if (raw.startsWith('ssh://')) {
    const u = new URL(raw);
    return {
      host: u.hostname,
      port: u.port ? parseInt(u.port, 10) : 22,
      username: decodeURIComponent(u.username || 'root'),
      keyPath: null,
    };
  }
  const tokens = raw.replace(/^ssh\s+/i, '').match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  let port = 22;
  let keyPath = null;
  let target = null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].replace(/^['"]|['"]$/g, '');
    if (t === '-p' && tokens[i + 1]) port = parseInt(tokens[++i].replace(/^['"]|['"]$/g, ''), 10) || 22;
    else if (/^-p\d+$/.test(t)) port = parseInt(t.slice(2), 10) || 22;
    else if (t === '-i' && tokens[i + 1]) keyPath = tokens[++i].replace(/^['"]|['"]$/g, '');
    else if (t === '-l' && tokens[i + 1]) i++;
    else if (t.startsWith('-')) continue;
    else if (!target) target = t;
  }
  if (!target) throw new Error('Could not find user@host in SSH command');
  const atIdx = target.lastIndexOf('@');
  const username = atIdx >= 0 ? target.slice(0, atIdx) : 'root';
  const hostPart = atIdx >= 0 ? target.slice(atIdx + 1) : target;
  const [host, maybePort] = hostPart.split(':');
  if (maybePort && port === 22) port = parseInt(maybePort, 10) || 22;
  return { host, port, username, keyPath };
}

function getLocalAgyBin() {
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  const candidates = [
    path.join(HOME_DIR, '.local', 'bin', 'agy'),
    '/usr/local/bin/agy',
    'agy',
  ];
  for (const c of candidates) {
    if (c === 'agy' || fs.existsSync(c)) return c;
  }
  return 'agy';
}

function mapModelToFlag(label) {
  const m = String(label || '').trim().toLowerCase();
  if (!m || m === 'default') return null;
  if (/^[a-z0-9._-]+$/.test(m)) return m;
  return null;
}

function mapModeToFlag(mode) {
  const m = String(mode || '').trim().toLowerCase();
  if (['auto', 'plan', 'accept-edits'].includes(m)) return m;
  return null;
}

function mapEffortToFlag(effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (['low', 'medium', 'high', 'xhigh'].includes(e)) return e;
  return null;
}

function maskUsername(u) {
  if (!u) return '';
  if (u.length <= 10) return u;
  return `${u.slice(0, 6)}...${u.slice(-4)}`;
}

// --- Runtime State ---
const state = {
  mode: INITIAL_MODE,
  ssh: {
    client: null,
    connected: false,
    connecting: false,
    host: null,
    port: null,
    usernameMasked: null,
    lastError: null,
    remoteHome: null,
    remoteWorkspace: null,
  },
  hub: {
    running: false,
    url: null,
    port: 4400,
    startedAt: null,
  },
};

function sshExec(cmd) {
  return new Promise((resolve, reject) => {
    if (!state.ssh.connected || !state.ssh.client) {
      return reject(new Error('SSH is not connected'));
    }
    state.ssh.client.exec(cmd, (err, stream) => {
      if (err) return reject(err);
      let stdout = '';
      let stderr = '';
      stream.on('data', (d) => { stdout += d.toString('utf8'); });
      stream.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      stream.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
  });
}

function getSftp() {
  return new Promise((resolve, reject) => {
    if (!state.ssh.connected || !state.ssh.client) {
      return reject(new Error('SSH is not connected'));
    }
    state.ssh.client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
  });
}

function ensureSeedData() {
  const sessions = readJson(SESSIONS_FILE, null);
  if (!Array.isArray(sessions) || sessions.length === 0) {
    writeJsonAtomic(SESSIONS_FILE, [
      {
        id: 'sess_default',
        title: 'Main Workspace',
        model: 'default',
        mode: 'turbo',
        effort: 'medium',
        conversationId: null,
        createdAt: new Date().toISOString(),
        messages: [],
      },
    ]);
  }
}
ensureSeedData();

function parseHubUrl(text, fallbackPort) {
  const m = String(text || '').match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+[^\s'"]*/);
  return m ? m[0] : `http://localhost:${fallbackPort}`;
}

function computeDiskLevel(disk, uploadsUsedBytes = 0) {
  if (IS_CODESPACES || uploadsUsedBytes > 0) {
    if (uploadsUsedBytes >= 10 * 1024 * 1024 * 1024) return 'critical';
    if (uploadsUsedBytes >= 6 * 1024 * 1024 * 1024) return 'warn';
  }
  if (!disk || !disk.total) return 'ok';
  const pct = (disk.used / disk.total) * 100;
  if (pct >= 90) return 'critical';
  if (pct >= 75) return 'warn';
  return 'ok';
}

// Cap concurrent ffmpeg encodes based on CPU count (2-core -> 1 job at a time)
const MAX_CONCURRENT_JOBS = Math.max(1, Math.floor(os.cpus().length / 2));

// --- Media Job Queue & Chunked Upload Store ---
const jobQueue = new MediaJobQueue({
  workspaceRoot: WORKSPACE_ROOT,
  safeJoin,
  maxConcurrent: MAX_CONCURRENT_JOBS,
});

const uploadStore = new ChunkedUploadStore({
  chunksRoot: CHUNKS_DIR,
  workspaceRoot: WORKSPACE_ROOT,
  safeJoin,
  sanitizeFilename,
});

// --- Express App ---
const app = express();

// CORS for Capacitor Android APK (https://localhost, capacitor://localhost, loopback)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (
    origin === 'https://localhost' ||
    origin === 'http://localhost' ||
    origin === 'capacitor://localhost' ||
    origin.startsWith('http://127.0.0.1:') ||
    origin.startsWith('http://localhost:')
  )) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Pocket-Token');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function authMiddleware(req, res, next) {
  const tok = getCurrentToken();
  if (!tok) return next();
  const provided = req.headers['x-pocket-token'] || req.query.t || '';
  if (provided === tok) return next();
  return res.status(401).json({ error: 'Unauthorized: missing or invalid access token' });
}

app.use('/api', authMiddleware);

// Raw binary parser specifically for chunked uploads
app.use('/api/uploads/:id/chunk', express.raw({ type: '*/*', limit: '25mb' }));
app.use(express.json({ limit: '6mb' }));

// Multipart upload (kept for simple single-request uploads & Share Sheet)
const uploadStorage = multer.diskStorage({
  destination: (req, _file, cb) => {
    try {
      const targetRel = req.query.dir || 'uploads';
      const dest = safeJoin(WORKSPACE_ROOT, targetRel);
      fs.mkdirSync(dest, { recursive: true });
      cb(null, dest);
    } catch (err) {
      cb(err);
    }
  },
  filename: (_req, file, cb) => cb(null, sanitizeFilename(file.originalname)),
});
const upload = multer({ storage: uploadStorage, limits: { fileSize: 4 * 1024 * 1024 * 1024 } });
const sshUpload = multer({ dest: path.join(os.tmpdir(), 'pocket-agy-uploads'), limits: { fileSize: 4 * 1024 * 1024 * 1024 } });

// --- API: Status & Pairing ---
app.get('/api/app-info', (_req, res) => {
  res.json({
    version: SERVER_VERSION,
    edition: 'codespaces',
    mode: state.mode,
    codespaceName: CODESPACE_NAME,
    codespaceRepo: CODESPACE_REPO,
    isCodespaces: IS_CODESPACES,
    time: new Date().toISOString(),
  });
});

app.get('/api/status', async (_req, res) => {
  try {
    if (state.mode === 'local') {
      const agyBin = getLocalAgyBin();
      const [agyRes, ffRes, dfRes, freeRes, tmuxRes, whRes] = await Promise.all([
        execFileAsync(agyBin, ['--version']),
        execFileAsync('which', ['ffmpeg']),
        execFileAsync('df', ['-B1', WORKSPACE_ROOT]),
        execFileAsync('free', ['-b']),
        execFileAsync('tmux', ['has-session', '-t', 'agy-hub']),
        execFileAsync('bash', ['-lc', 'command -v whisper >/dev/null 2>&1 || python3 -c "import faster_whisper" 2>/dev/null || [ -x "$HOME/.pocket-agy/whisper-venv/bin/python" ]']),
      ]);

      let disk = { total: 0, used: 0, free: 0 };
      const dfLines = dfRes.stdout.trim().split('\n');
      if (dfLines.length >= 2) {
        const parts = dfLines[1].trim().split(/\s+/);
        disk = {
          total: parseInt(parts[1], 10) || 0,
          used: parseInt(parts[2], 10) || 0,
          free: parseInt(parts[3], 10) || 0,
        };
      }

      let mem = { total: os.totalmem(), used: os.totalmem() - os.freemem(), free: os.freemem() };
      const freeLines = freeRes.stdout.trim().split('\n');
      if (freeLines.length >= 2) {
        const parts = freeLines[1].trim().split(/\s+/);
        const total = parseInt(parts[1], 10);
        const used = parseInt(parts[2], 10);
        const avail = parseInt(parts[6] || parts[3], 10);
        if (total > 0) mem = { total, used, free: avail };
      }

      state.hub.running = tmuxRes.code === 0;
      if (state.hub.running && !state.hub.url) {
        const cap = await execFileAsync('tmux', ['capture-pane', '-t', 'agy-hub', '-p']);
        state.hub.url = parseHubUrl(cap.stdout, state.hub.port);
      }

      const activeJobs = jobQueue.list().filter((j) => j.status === 'running' || j.status === 'queued').length;
      const uploadsUsedBytes = dirSizeBytes(UPLOADS_DIR);
      const cpus = os.cpus().length;
      const estMonthlyHours = Math.floor(FREE_CORE_HOURS_MONTH / Math.max(1, cpus));

      return res.json({
        version: SERVER_VERSION,
        edition: 'codespaces',
        mode: 'local',
        connected: true,
        host: CODESPACE_NAME || os.hostname(),
        arch: os.arch(),
        platform: os.platform(),
        cpus,
        mem,
        disk,
        diskLevel: computeDiskLevel(disk, uploadsUsedBytes),
        workspace: WORKSPACE_ROOT,
        agyInstalled: agyRes.code === 0,
        agyVersion: agyRes.code === 0 ? agyRes.stdout.trim().split('\n')[0] : null,
        ffmpegInstalled: ffRes.code === 0,
        whisperInstalled: whRes.code === 0,
        activeJobs,
        maxConcurrentJobs: MAX_CONCURRENT_JOBS,
        codespaces: {
          active: IS_CODESPACES,
          name: CODESPACE_NAME,
          repo: CODESPACE_REPO,
          freeStorageQuotaBytes: FREE_STORAGE_QUOTA_BYTES,
          freeCoreHoursMonth: FREE_CORE_HOURS_MONTH,
          estMonthlyHours,
          uploadsUsedBytes,
        },
        hub: state.hub,
        authRequired: Boolean(getCurrentToken()),
      });
    }

    if (!state.ssh.connected) {
      return res.json({
        version: SERVER_VERSION,
        mode: 'ssh',
        connected: false,
        connecting: state.ssh.connecting,
        lastError: state.ssh.lastError,
        authRequired: Boolean(getCurrentToken()),
      });
    }

    const probe = await sshExec(
      [
        'echo "HOST=$(hostname)"',
        'echo "ARCH=$(uname -m)"',
        'echo "CPUS=$(nproc 2>/dev/null || echo 1)"',
        'echo "MEM=$(free -b 2>/dev/null | awk \'NR==2{print $2,$3,$7}\')"',
        'echo "DISK=$(df -B1 "$HOME" 2>/dev/null | awk \'NR==2{print $2,$3,$4}\')"',
        'echo "HOME=$HOME"',
        'echo "AGY=$( (command -v agy || ([ -x "$HOME/.local/bin/agy" ] && echo "$HOME/.local/bin/agy")) | head -n1 )"',
        'echo "AGY_VER=$( (command -v agy >/dev/null 2>&1 && agy --version || ([ -x "$HOME/.local/bin/agy" ] && "$HOME/.local/bin/agy" --version)) 2>/dev/null | head -n1 )"',
        'echo "FFMPEG=$(command -v ffmpeg >/dev/null 2>&1 && echo yes || echo no)"',
        'echo "TMUX_HUB=$(tmux has-session -t agy-hub 2>/dev/null && echo yes || echo no)"',
      ].join('; ')
    );

    const map = {};
    for (const line of probe.stdout.split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) map[line.slice(0, idx)] = line.slice(idx + 1).trim();
    }
    const [mTot, mUsed, mFree] = (map.MEM || '0 0 0').split(/\s+/).map((n) => parseInt(n, 10) || 0);
    const [dTot, dUsed, dFree] = (map.DISK || '0 0 0').split(/\s+/).map((n) => parseInt(n, 10) || 0);
    state.ssh.remoteHome = map.HOME || '/root';
    state.ssh.remoteWorkspace = `${state.ssh.remoteHome}/workspace`;
    state.hub.running = map.TMUX_HUB === 'yes';
    const disk = { total: dTot, used: dUsed, free: dFree };

    return res.json({
      version: SERVER_VERSION,
      mode: 'ssh',
      connected: true,
      host: `${map.HOST || state.ssh.host} (${state.ssh.usernameMasked})`,
      sshHost: state.ssh.host,
      sshPort: state.ssh.port,
      arch: map.ARCH || 'unknown',
      cpus: parseInt(map.CPUS, 10) || 1,
      mem: { total: mTot, used: mUsed, free: mFree },
      disk,
      diskLevel: computeDiskLevel(disk),
      workspace: state.ssh.remoteWorkspace,
      agyInstalled: Boolean(map.AGY || map.AGY_VER),
      agyVersion: map.AGY_VER || null,
      ffmpegInstalled: map.FFMPEG === 'yes',
      whisperInstalled: false,
      activeJobs: 0,
      hub: state.hub,
      authRequired: Boolean(getCurrentToken()),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/pairing/qr', async (req, res) => {
  try {
    const rawBase = String(req.query.baseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    const tok = getCurrentToken();
    const pairUrl = tok ? `${rawBase}/#t=${encodeURIComponent(tok)}` : rawBase;
    const dataUrl = await QRCode.toDataURL(pairUrl, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 240,
      color: { dark: '#0e1013', light: '#ffffff' },
    });
    res.json({ ok: true, pairUrl, dataUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/rotate', (req, res) => {
  try {
    const newToken = crypto.randomBytes(18).toString('base64url');
    setRuntimeToken(newToken);
    const rawBase = String(req.body?.baseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    res.json({ ok: true, token: newToken, pairUrl: `${rawBase}/#t=${newToken}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Mode Switch & SSH Connect ---
app.post('/api/mode', (req, res) => {
  const { mode } = req.body || {};
  if (mode !== 'local' && mode !== 'ssh') return res.status(400).json({ error: 'Invalid mode' });
  state.mode = mode;
  res.json({ mode: state.mode });
});

app.post('/api/ssh/connect', async (req, res) => {
  try {
    const { sshCommand, password, privateKey, passphrase } = req.body || {};
    const parsed = parseSshCommand(sshCommand);
    if (state.ssh.client) { try { state.ssh.client.end(); } catch {} state.ssh.client = null; }
    state.mode = 'ssh';
    state.ssh.connecting = true;
    state.ssh.connected = false;
    state.ssh.lastError = null;

    const conn = new SSHClient();
    const connectOpts = {
      host: parsed.host,
      port: parsed.port,
      username: parsed.username,
      readyTimeout: 20000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
      tryKeyboard: true,
      authHandler: ['none', 'publickey', 'keyboard-interactive', 'password'],
    };
    if (privateKey && String(privateKey).trim()) {
      connectOpts.privateKey = privateKey;
      if (passphrase) connectOpts.passphrase = passphrase;
    } else if (password) {
      connectOpts.password = password;
    }
    conn.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => password || '')));
    await new Promise((resolve, reject) => {
      let settled = false;
      conn.once('ready', () => { if (!settled) { settled = true; resolve(); } });
      conn.once('error', (err) => { if (!settled) { settled = true; reject(err); } });
      conn.connect(connectOpts);
    });
    conn.on('close', () => { state.ssh.connected = false; state.ssh.client = null; });
    state.ssh.client = conn;
    state.ssh.connected = true;
    state.ssh.connecting = false;
    state.ssh.host = parsed.host;
    state.ssh.port = parsed.port;
    state.ssh.usernameMasked = maskUsername(parsed.username);
    await sshExec('mkdir -p "$HOME/workspace/uploads"');
    res.json({ ok: true, host: parsed.host, port: parsed.port, usernameMasked: state.ssh.usernameMasked });
  } catch (err) {
    state.ssh.connecting = false;
    state.ssh.connected = false;
    state.ssh.lastError = err.message;
    res.status(400).json({ error: `SSH connection failed: ${err.message}` });
  }
});

app.post('/api/ssh/disconnect', (_req, res) => {
  if (state.ssh.client) { try { state.ssh.client.end(); } catch {} state.ssh.client = null; }
  state.ssh.connected = false;
  state.ssh.lastError = null;
  res.json({ ok: true });
});

// --- API: Provisioner ---
app.post('/api/provision', async (req, res) => {
  const { installFfmpeg = true, updateAgy = false, installWhisper = false } = req.body || {};
  const lines = [
    'set -e',
    'export PATH="$HOME/.local/bin:$PATH"',
    'echo ">>> Checking architecture & memory..."',
    'uname -m && free -h | head -n2',
    'if command -v apt-get >/dev/null 2>&1; then',
    '  SUDO=""; [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && SUDO="sudo"',
    `  echo ">>> Installing tmux, curl, git, python3${installFfmpeg ? ', ffmpeg' : ''}..."`,
    '  $SUDO apt-get update -y -qq',
    `  $SUDO apt-get install -y -qq tmux curl git python3 ca-certificates${installFfmpeg ? ' ffmpeg' : ''}`,
    'fi',
    'if ! command -v agy >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/agy" ]; then',
    '  echo ">>> Installing official Antigravity CLI (agy)..."',
    '  curl -fsSL https://antigravity.google/cli/install.sh | bash',
    `elif [ "${updateAgy ? '1' : '0'}" = "1" ]; then`,
    '  echo ">>> Updating Antigravity CLI (agy)..."',
    '  agy update || "$HOME/.local/bin/agy" update',
    'else',
    '  echo ">>> Antigravity CLI already installed."',
    'fi',
  ];
  if (installWhisper) {
    lines.push(
      'echo ">>> Installing faster-whisper into ~/.pocket-agy/whisper-venv..."',
      'python3 -m venv "$HOME/.pocket-agy/whisper-venv"',
      '"$HOME/.pocket-agy/whisper-venv/bin/pip" install -q faster-whisper',
      'echo ">>> faster-whisper installed (tiny model downloads on first video)."'
    );
  }
  lines.push(
    'mkdir -p "$HOME/workspace/uploads"',
    'echo ">>> Done! agy version:"',
    '(command -v agy >/dev/null 2>&1 && agy --version) || "$HOME/.local/bin/agy" --version || true'
  );
  const script = lines.join('\n');

  try {
    if (state.mode === 'local') {
      const r = await execFileAsync('bash', ['-lc', script]);
      return res.json({ ok: r.code === 0, log: r.stdout + (r.stderr ? '\n' + r.stderr : '') });
    }
    const r = await sshExec(`bash -lc ${shQuote(script)}`);
    res.json({ ok: r.code === 0, log: r.stdout + (r.stderr ? '\n' + r.stderr : '') });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: agy --hub Control ---
app.get('/api/hub/status', async (_req, res) => {
  try {
    if (state.mode === 'local') {
      const t = await execFileAsync('tmux', ['has-session', '-t', 'agy-hub']);
      state.hub.running = t.code === 0;
      if (state.hub.running) {
        const cap = await execFileAsync('tmux', ['capture-pane', '-t', 'agy-hub', '-p']);
        state.hub.url = parseHubUrl(cap.stdout, state.hub.port);
      }
      return res.json({ hub: state.hub });
    }
    if (!state.ssh.connected) return res.json({ hub: { ...state.hub, running: false } });
    const r = await sshExec('tmux has-session -t agy-hub 2>/dev/null && tmux capture-pane -t agy-hub -p || echo "__STOPPED__"');
    if (r.stdout.includes('__STOPPED__')) {
      state.hub.running = false;
      return res.json({ hub: state.hub });
    }
    state.hub.running = true;
    state.hub.url = parseHubUrl(r.stdout, state.hub.port);
    res.json({
      hub: state.hub,
      sshTunnelCmd: state.ssh.host
        ? `ssh -p ${state.ssh.port || 22} -L ${state.hub.port}:127.0.0.1:${state.hub.port} <token>@${state.ssh.host}`
        : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/hub/start', async (req, res) => {
  const port = Math.max(1024, Math.min(65535, parseInt(req.body?.port || '4400', 10) || 4400));
  const startCmd = [
    'export PATH="$HOME/.local/bin:$PATH"',
    'mkdir -p "$HOME/workspace"',
    'tmux kill-session -t agy-hub 2>/dev/null || true',
    `tmux new-session -d -s agy-hub "export PATH=\\"$HOME/.local/bin:$PATH\\"; cd \\"${state.mode === 'local' ? WORKSPACE_ROOT : '$HOME/workspace'}\\"; agy --hub --hub-port ${port}"`,
    'sleep 2',
    'tmux capture-pane -t agy-hub -p',
  ].join('\n');

  try {
    const r = state.mode === 'local'
      ? await execFileAsync('bash', ['-lc', startCmd])
      : await sshExec(`bash -lc ${shQuote(startCmd)}`);
    const out = r.stdout + '\n' + r.stderr;
    state.hub = { running: true, port, url: parseHubUrl(out, port), startedAt: new Date().toISOString() };
    res.json({
      ok: true,
      hub: state.hub,
      output: out.trim(),
      sshTunnelCmd: `gh codespace ports forward ${port}:${port}${CODESPACE_NAME ? ' -c ' + CODESPACE_NAME : ''}`,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/hub/stop', async (_req, res) => {
  try {
    const stopCmd = 'tmux kill-session -t agy-hub 2>/dev/null || true';
    if (state.mode === 'local') await execFileAsync('bash', ['-lc', stopCmd]);
    else await sshExec(stopCmd);
    state.hub.running = false;
    state.hub.url = null;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Multi-Account Profile Store & Detached Background Chat Run Manager ---
const profileStore = new ProfileStore({
  dataDir: DATA_DIR,
  defaultHomeDir: HOME_DIR,
  readJson,
  writeJsonAtomic,
});

const chatRuns = new ChatRunManager({
  readSessions: () => readJson(SESSIONS_FILE, []),
  writeSessions: (data) => writeJsonAtomic(SESSIONS_FILE, data),
  getAgyBin: getLocalAgyBin,
  workspaceRoot: WORKSPACE_ROOT,
  homeDir: HOME_DIR,
  shQuote,
});

// --- API: Multi-Account Profiles (isolated HOME directories, shared workspace) ---
app.get('/api/profiles', (_req, res) => {
  res.json(profileStore.list());
});

app.post('/api/profiles', (req, res) => {
  try {
    const { label } = req.body || {};
    res.status(201).json(profileStore.create(label));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

app.post('/api/profiles/active', (req, res) => {
  try {
    const { profileId } = req.body || {};
    res.json(profileStore.setActive(profileId));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

app.delete('/api/profiles/:id', (req, res) => {
  try {
    const id = req.params.id;
    // Stop any running chat on this profile before deleting it
    for (const r of chatRuns.listActive()) {
      if (r.profileId === id) chatRuns.stop(r.id);
    }
    res.json(profileStore.remove(id));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

// --- API: Sessions CRUD + CLI History Import ---
function enrichSessions(sessions) {
  const activeRuns = chatRuns.listActive();
  return sessions.map((s) => {
    const run = activeRuns.find((r) => r.sessionId === s.id);
    return {
      ...s,
      profileId: s.profileId || 'default',
      activeRunId: run ? run.id : null,
      running: Boolean(run),
    };
  });
}

app.get('/api/sessions', (_req, res) => {
  res.json(enrichSessions(readJson(SESSIONS_FILE, [])));
});

app.post('/api/sessions', (req, res) => {
  const sessions = readJson(SESSIONS_FILE, []);
  const { title, model = 'default', mode = 'turbo', effort = 'medium', profileId } = req.body || {};
  const activeProfileId = profileId || profileStore.getActiveProfileId();
  const now = new Date().toISOString();
  const session = {
    id: 'sess_' + crypto.randomBytes(6).toString('hex'),
    title: String(title || `Session ${sessions.length + 1}`).slice(0, 80),
    model,
    mode,
    effort,
    profileId: activeProfileId,
    conversationId: null,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  sessions.unshift(session);
  writeJsonAtomic(SESSIONS_FILE, sessions);
  res.status(201).json({ ...session, activeRunId: null, running: false });
});

app.post('/api/sessions/import', (req, res) => {
  const { conversationId, title, profileId } = req.body || {};
  const cid = String(conversationId || '').trim();
  if (!cid) return res.status(400).json({ error: 'conversationId is required' });
  const targetProfile = profileId || profileStore.getActiveProfileId();
  const sessions = readJson(SESSIONS_FILE, []);
  const existing = sessions.find((s) => s.conversationId === cid);
  if (existing) {
    return res.json({ session: existing, reused: true });
  }
  const now = new Date().toISOString();
  const session = {
    id: 'sess_' + crypto.randomBytes(6).toString('hex'),
    title: String(title || `CLI ${cid.slice(0, 8)}`).slice(0, 80),
    model: 'default',
    mode: 'turbo',
    effort: 'medium',
    profileId: targetProfile,
    conversationId: cid,
    importedFromCli: true,
    createdAt: now,
    updatedAt: now,
    messages: [
      {
        id: 'm_' + crypto.randomBytes(4).toString('hex'),
        role: 'assistant',
        text: `Linked to existing Antigravity CLI conversation \`${cid}\`. Send a message below to continue it with full context.`,
        ts: now,
      },
    ],
  };
  sessions.unshift(session);
  writeJsonAtomic(SESSIONS_FILE, sessions);
  res.status(201).json({ session: { ...session, activeRunId: null, running: false }, reused: false });
});

app.get('/api/cli/conversations', async (req, res) => {
  try {
    const profileId = String(req.query.profileId || profileStore.getActiveProfileId());
    const profileHome = profileStore.getHomeDir(profileId);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    let r;
    if (state.mode === 'local') {
      r = await execFileAsync(getLocalAgyBin(), ['conversations', 'list', '--limit', String(limit)], {
        cwd: WORKSPACE_ROOT,
        env: { ...process.env, HOME: profileHome, PATH: `${HOME_DIR}/.local/bin:${profileHome}/.local/bin:${process.env.PATH || ''}` },
      });
    } else if (state.ssh.connected) {
      r = await sshExec(`export PATH="$HOME/.local/bin:$PATH"; cd "$HOME/workspace"; agy conversations list --limit ${limit}`);
    } else {
      return res.status(400).json({ error: 'Not connected', conversations: [] });
    }
    const conversations = parseCliConversationsList(r.stdout);
    res.json({
      ok: r.code === 0,
      profileId,
      conversations,
      raw: conversations.length ? undefined : (r.stdout || r.stderr || '').trim().slice(0, 800),
    });
  } catch (err) {
    res.status(500).json({ error: err.message, conversations: [] });
  }
});

app.patch('/api/sessions/:id', (req, res) => {
  const sessions = readJson(SESSIONS_FILE, []);
  const s = sessions.find((item) => item.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Session not found' });
  const { title, model, mode, effort, profileId, conversationId, resetConversation } = req.body || {};
  if (title !== undefined) s.title = String(title).trim().slice(0, 80) || s.title;
  if (model !== undefined) s.model = String(model);
  if (mode !== undefined) s.mode = String(mode);
  if (effort !== undefined) s.effort = String(effort);
  if (profileId !== undefined) s.profileId = String(profileId || 'default');
  if (conversationId !== undefined) s.conversationId = conversationId ? String(conversationId) : null;
  if (resetConversation) s.conversationId = null;
  s.updatedAt = new Date().toISOString();
  writeJsonAtomic(SESSIONS_FILE, sessions);
  const run = chatRuns.findActiveBySession(s.id);
  res.json({ ...s, activeRunId: run ? run.id : null, running: Boolean(run) });
});

app.delete('/api/sessions/:id', (req, res) => {
  const active = chatRuns.findActiveBySession(req.params.id);
  if (active) chatRuns.stop(active.id);
  let sessions = readJson(SESSIONS_FILE, []).filter((item) => item.id !== req.params.id);
  if (sessions.length === 0) {
    const now = new Date().toISOString();
    sessions.push({
      id: 'sess_' + crypto.randomBytes(6).toString('hex'),
      title: 'Main Workspace',
      model: 'default',
      mode: 'turbo',
      effort: 'medium',
      profileId: profileStore.getActiveProfileId(),
      conversationId: null,
      createdAt: now,
      updatedAt: now,
      messages: [],
    });
  }
  writeJsonAtomic(SESSIONS_FILE, sessions);
  res.json({ ok: true, sessions: enrichSessions(sessions) });
});

// --- API: Detached Background Chat Runs (survives app switches & network drops!) ---
function buildAgyChatArgs(session, fullPrompt) {
  const cliArgs = ['-p', fullPrompt, '--output-format', 'stream-json'];
  if (session.conversationId) {
    cliArgs.push('--conversation', session.conversationId);
  }
  const modelFlag = mapModelToFlag(session.model);
  if (modelFlag) cliArgs.push('--model', modelFlag);
  if (session.mode === 'turbo') {
    cliArgs.push('--dangerously-skip-permissions');
  } else {
    const modeFlag = mapModeToFlag(session.mode);
    if (modeFlag) cliArgs.push('--mode', modeFlag);
  }
  const effortFlag = mapEffortToFlag(session.effort);
  if (effortFlag) cliArgs.push('--effort', effortFlag);
  return cliArgs;
}

function enqueueChatRun({ sessionId, message, attachments = [], profileId }) {
  const promptText = String(message || '').trim();
  if (!promptText) {
    const err = new Error('Message is empty');
    err.status = 400;
    throw err;
  }
  const sessions = readJson(SESSIONS_FILE, []);
  const session = sessions.find((s) => s.id === sessionId) || sessions[0];
  if (!session) {
    const err = new Error('Session not found');
    err.status = 404;
    throw err;
  }
  const activeProfileId = profileId || session.profileId || profileStore.getActiveProfileId();
  session.profileId = activeProfileId;
  const profileHome = profileStore.getHomeDir(activeProfileId);

  const fullPrompt = attachments.length
    ? `${promptText}\n\nAttached workspace files: ${attachments.join(', ')}`
    : promptText;
  const cliArgs = buildAgyChatArgs(session, fullPrompt);

  const userMsg = {
    id: 'm_' + crypto.randomBytes(4).toString('hex'),
    role: 'user',
    text: promptText,
    attachments,
    profileId: activeProfileId,
    ts: new Date().toISOString(),
  };
  session.messages.push(userMsg);
  session.updatedAt = userMsg.ts;
  writeJsonAtomic(SESSIONS_FILE, sessions);

  const run = chatRuns.start({
    session,
    promptText,
    cliArgs,
    mode: state.mode,
    profileHome,
    profileId: activeProfileId,
    sshClient: state.ssh.connected ? state.ssh.client : null,
  });
  return { run, session: { ...session, activeRunId: run.id, running: true } };
}

app.post('/api/chat/start', (req, res) => {
  try {
    const { run, session } = enqueueChatRun(req.body || {});
    res.status(202).json({ ok: true, run, session });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message, activeRun: err.activeRun || null });
  }
});

app.get('/api/chat/runs', (_req, res) => {
  res.json({ runs: chatRuns.list(), active: chatRuns.listActive() });
});

app.get('/api/chat/runs/:id', (req, res) => {
  const run = chatRuns.get(req.params.id);
  if (!run) return res.status(404).json({ error: 'Chat run not found' });
  res.json({ run });
});

app.get('/api/chat/runs/:id/stream', (req, res) => {
  const rawFrom = req.query.from ?? req.headers['last-event-id'] ?? '0';
  const fromIdx = parseInt(String(rawFrom), 10) || 0;
  chatRuns.attachSse(req.params.id, req, res, fromIdx);
});

app.post('/api/chat/runs/:id/stop', (req, res) => {
  const run = chatRuns.stop(req.params.id);
  if (!run) return res.status(404).json({ error: 'Chat run not found' });
  res.json({ ok: true, run });
});

// Backwards-compatible SSE endpoint — now backed by detached ChatRunManager (never kills agy on disconnect!)
app.post('/api/chat/stream', (req, res) => {
  try {
    const { run } = enqueueChatRun(req.body || {});
    chatRuns.attachSse(run.id, req, res, 0);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

// --- API: Chunked / Resumable Uploads ---
app.post('/api/uploads/init', (req, res) => {
  try {
    const { filename, dir = 'uploads', totalSize = 0 } = req.body || {};
    if (!filename) return res.status(400).json({ error: 'filename is required' });
    res.status(201).json(uploadStore.init({ filename, dir, totalSize }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get('/api/uploads/:id/status', (req, res) => {
  try {
    res.json(uploadStore.status(req.params.id));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/uploads/:id/chunk', (req, res) => {
  try {
    const offset = req.query.offset ?? req.headers['x-upload-offset'] ?? 0;
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const meta = uploadStore.writeChunk(req.params.id, offset, buf);
    res.json({ ok: true, received: meta.received, totalSize: meta.totalSize });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, expectedOffset: err.expectedOffset });
  }
});

app.post('/api/uploads/:id/complete', (req, res) => {
  try {
    res.json(uploadStore.complete(req.params.id));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, expectedOffset: err.expectedOffset });
  }
});

app.delete('/api/uploads/:id', (req, res) => {
  try {
    res.json(uploadStore.abort(req.params.id));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// --- API: Files & Editor ---
app.get('/api/files', async (req, res) => {
  const relDir = String(req.query.path || '').replace(/^\/+/, '');
  try {
    if (state.mode === 'local') {
      const targetDir = safeJoin(WORKSPACE_ROOT, relDir);
      fs.mkdirSync(targetDir, { recursive: true });
      const entries = fs.readdirSync(targetDir, { withFileTypes: true }).map((d) => {
        const full = path.join(targetDir, d.name);
        const st = fs.statSync(full);
        const isDir = d.isDirectory();
        return {
          name: d.name,
          path: path.posix.join(relDir.replace(/\\/g, '/'), d.name),
          isDir,
          size: isDir ? dirSizeBytes(full) : st.size,
          mtime: st.mtime.toISOString(),
        };
      });
      entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
      return res.json({ path: relDir, entries });
    }

    if (!state.ssh.connected) return res.status(400).json({ error: 'SSH is not connected' });
    const base = state.ssh.remoteWorkspace || `${state.ssh.remoteHome || ''}/workspace`;
    const cleanRel = relDir.split('/').filter((p) => p && p !== '.' && p !== '..').join('/');
    const remoteDir = cleanRel ? `${base}/${cleanRel}` : base;
    const sftp = await getSftp();
    const list = await new Promise((resolve, reject) => {
      sftp.readdir(remoteDir, (err, items) => (err ? reject(err) : resolve(items || [])));
    });
    const entries = list.map((item) => {
      const isDir = (item.attrs.mode & 0o40000) === 0o40000;
      return {
        name: item.filename,
        path: cleanRel ? `${cleanRel}/${item.filename}` : item.filename,
        isDir,
        size: item.attrs.size || 0,
        mtime: new Date((item.attrs.mtime || 0) * 1000).toISOString(),
      };
    });
    entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
    res.json({ path: cleanRel, entries });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Recursive file search for @ autocomplete in Chat
app.get('/api/files/search', (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const results = [];
    const walk = (dir, rel, depth) => {
      if (depth > 4 || results.length >= 200) return;
      let items = [];
      try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const d of items) {
        if (d.name === 'node_modules' || d.name === '.git') continue;
        const r = rel ? `${rel}/${d.name}` : d.name;
        const full = path.join(dir, d.name);
        if (!d.isDirectory()) {
          if (!q || r.toLowerCase().includes(q)) {
            results.push({ name: d.name, path: r, mention: `@${r}` });
          }
        } else {
          walk(full, r, depth + 1);
        }
        if (results.length >= 200) return;
      }
    };
    walk(WORKSPACE_ROOT, '', 0);
    results.sort((a, b) => {
      const aUp = a.path.startsWith('uploads/') ? 0 : 1;
      const bUp = b.path.startsWith('uploads/') ? 0 : 1;
      return aUp - bUp || a.path.localeCompare(b.path);
    });
    res.json({ entries: results.slice(0, 40) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/files/disk-breakdown', async (_req, res) => {
  try {
    const top = fs.readdirSync(WORKSPACE_ROOT, { withFileTypes: true }).map((d) => {
      const full = path.join(WORKSPACE_ROOT, d.name);
      return {
        name: d.name,
        isDir: d.isDirectory(),
        size: d.isDirectory() ? dirSizeBytes(full) : fs.statSync(full).size,
      };
    }).sort((a, b) => b.size - a.size);

    const dfRes = await execFileAsync('df', ['-B1', WORKSPACE_ROOT]);
    let disk = { total: 0, used: 0, free: 0 };
    const lines = dfRes.stdout.trim().split('\n');
    if (lines.length >= 2) {
      const p = lines[1].trim().split(/\s+/);
      disk = { total: parseInt(p[1], 10) || 0, used: parseInt(p[2], 10) || 0, free: parseInt(p[3], 10) || 0 };
    }
    res.json({ disk, diskLevel: computeDiskLevel(disk), items: top });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// In-app code/text editor read & save
app.get('/api/files/content', (req, res) => {
  try {
    const relPath = String(req.query.path || '');
    if (!relPath) return res.status(400).json({ error: 'Missing path' });
    const full = safeJoin(WORKSPACE_ROOT, relPath);
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) return res.status(404).json({ error: 'File not found' });
    const st = fs.statSync(full);
    if (st.size > 2 * 1024 * 1024) return res.status(413).json({ error: 'File exceeds 2 MB editor limit' });
    const content = fs.readFileSync(full, 'utf8');
    res.json({ path: relPath, size: st.size, content });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.put('/api/files/content', (req, res) => {
  try {
    const { path: relPath, content } = req.body || {};
    if (!relPath || typeof content !== 'string') return res.status(400).json({ error: 'path and content required' });
    const full = safeJoin(WORKSPACE_ROOT, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    res.json({ ok: true, path: relPath, size: Buffer.byteLength(content, 'utf8') });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/files/mkdir', (req, res) => {
  try {
    const { parent = '', name } = req.body || {};
    const cleanName = sanitizeFilename(name);
    const rel = parent ? `${parent.replace(/^\/+|\/+$/g, '')}/${cleanName}` : cleanName;
    const full = safeJoin(WORKSPACE_ROOT, rel);
    fs.mkdirSync(full, { recursive: true });
    res.status(201).json({ ok: true, path: rel });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/files/rename', (req, res) => {
  try {
    const { from, toName } = req.body || {};
    if (!from || !toName) return res.status(400).json({ error: 'from and toName required' });
    const fullFrom = safeJoin(WORKSPACE_ROOT, from);
    if (!fs.existsSync(fullFrom)) return res.status(404).json({ error: 'Source not found' });
    const dir = path.posix.dirname(from.replace(/\\/g, '/'));
    const safeTo = sanitizeFilename(toName);
    const relTo = dir === '.' ? safeTo : `${dir}/${safeTo}`;
    const fullTo = safeJoin(WORKSPACE_ROOT, relTo);
    fs.renameSync(fullFrom, fullTo);
    res.json({ ok: true, path: relTo });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/files/batch-delete', (req, res) => {
  try {
    const { paths = [] } = req.body || {};
    if (!Array.isArray(paths) || !paths.length) return res.status(400).json({ error: 'paths array required' });
    let deleted = 0;
    for (const rel of paths) {
      const full = safeJoin(WORKSPACE_ROOT, rel);
      if (full === WORKSPACE_ROOT) continue;
      if (fs.existsSync(full)) {
        fs.rmSync(full, { recursive: true, force: true });
        deleted++;
      }
    }
    res.json({ ok: true, deleted });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/files/upload', (req, res) => {
  const handler = state.mode === 'local' ? upload.single('file') : sshUpload.single('file');
  handler(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No file received' });
    const relDir = String(req.query.dir || 'uploads').split('/').filter((p) => p && p !== '.' && p !== '..').join('/') || 'uploads';
    const safeName = sanitizeFilename(req.file.originalname);
    const relPath = `${relDir}/${safeName}`;
    try {
      if (state.mode === 'local') {
        return res.json({ ok: true, file: { name: safeName, path: relPath, size: req.file.size, mention: `@${relPath}` } });
      }
      const sftp = await getSftp();
      const remoteDir = `${state.ssh.remoteWorkspace}/${relDir}`;
      await sshExec(`mkdir -p ${shQuote(remoteDir)}`);
      await new Promise((resolve, reject) => {
        sftp.fastPut(req.file.path, `${remoteDir}/${safeName}`, (putErr) => (putErr ? reject(putErr) : resolve()));
      });
      fs.unlink(req.file.path, () => {});
      res.json({ ok: true, file: { name: safeName, path: relPath, size: req.file.size, mention: `@${relPath}` } });
    } catch (uploadErr) {
      if (req.file?.path && state.mode === 'ssh') fs.unlink(req.file.path, () => {});
      res.status(500).json({ error: uploadErr.message });
    }
  });
});

app.get('/api/files/download', async (req, res) => {
  const relPath = String(req.query.path || '');
  const inline = req.query.inline === '1';
  if (!relPath) return res.status(400).json({ error: 'Missing path' });
  try {
    if (state.mode === 'local') {
      const full = safeJoin(WORKSPACE_ROOT, relPath);
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) return res.status(404).json({ error: 'File not found' });
      if (inline) return res.sendFile(full);
      return res.download(full, path.basename(full));
    }
    const cleanRel = relPath.split('/').filter((p) => p && p !== '.' && p !== '..').join('/');
    const remotePath = `${state.ssh.remoteWorkspace}/${cleanRel}`;
    const sftp = await getSftp();
    const stat = await new Promise((resolve, reject) => sftp.stat(remotePath, (err, st) => (err ? reject(err) : resolve(st))));
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${path.basename(cleanRel)}"`);
    const stream = sftp.createReadStream(remotePath);
    stream.on('error', (e) => { if (!res.headersSent) res.status(500).json({ error: e.message }); });
    stream.pipe(res);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/files', async (req, res) => {
  const relPath = String(req.query.path || '');
  if (!relPath) return res.status(400).json({ error: 'Missing path' });
  try {
    if (state.mode === 'local') {
      const full = safeJoin(WORKSPACE_ROOT, relPath);
      if (full === WORKSPACE_ROOT) return res.status(400).json({ error: 'Cannot delete workspace root' });
      fs.rmSync(full, { recursive: true, force: true });
      return res.json({ ok: true });
    }
    const cleanRel = relPath.split('/').filter((p) => p && p !== '.' && p !== '..').join('/');
    await sshExec(`rm -rf ${shQuote(`${state.ssh.remoteWorkspace}/${cleanRel}`)}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/files/cleanup-uploads', async (req, res) => {
  try {
    const olderThanDays = Number(req.body?.olderThanDays || 0);
    if (state.mode === 'local') {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      if (olderThanDays > 0) {
        const cutoff = Date.now() - olderThanDays * 86400 * 1000;
        let removed = 0;
        for (const name of fs.readdirSync(UPLOADS_DIR)) {
          const full = path.join(UPLOADS_DIR, name);
          if (fs.statSync(full).mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
            removed++;
          }
        }
        return res.json({ ok: true, removed });
      }
      fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      return res.json({ ok: true });
    }
    await sshExec(`rm -rf ${shQuote(`${state.ssh.remoteWorkspace}/uploads`)} && mkdir -p ${shQuote(`${state.ssh.remoteWorkspace}/uploads`)}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Async ffmpeg Background Job Queue ---
app.post('/api/jobs/ffmpeg', (req, res) => {
  try {
    const { path: relPath, action, options = {} } = req.body || {};
    if (!relPath || !action) return res.status(400).json({ error: 'path and action are required' });
    const job = jobQueue.enqueue({ inputPath: relPath, action, options });
    res.status(202).json({ ok: true, job });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

app.get('/api/jobs', (_req, res) => {
  res.json({ jobs: jobQueue.list() });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobQueue.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({ job });
});

app.post('/api/jobs/:id/cancel', (req, res) => {
  const job = jobQueue.cancel(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({ ok: true, job });
});

// --- Static PWA Frontend ---
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- HTTP + WebSocket Server (True PTY for xterm.js) ---
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws/terminal' });

function getTermSessionName(profileId) {
  const clean = String(profileId || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean || clean === 'default') return 'pocket-term';
  return `pocket-term-${clean.slice(0, 24)}`;
}

// --- API: Optional terminal reset ---
app.post('/api/term/reset', async (req, res) => {
  try {
    const profileId = String(req.body?.profileId || req.query?.profile || 'default');
    const tmuxName = getTermSessionName(profileId);
    if (state.mode === 'local') {
      await execFileAsync('tmux', ['kill-session', '-t', tmuxName]);
    } else if (state.ssh.connected) {
      await sshExec(`tmux kill-session -t ${shQuote(tmuxName)} 2>/dev/null || true`);
    }
    res.json({ ok: true, profileId, tmuxSession: tmuxName });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Keep-alive ping every 20s so mobile proxies do not drop idle sockets while logging in
const wsPingTimer = setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.isAlive === false) return client.terminate();
    client.isAlive = false;
    try { client.ping(); } catch {}
  });
}, 20000);
wss.on('close', () => clearInterval(wsPingTimer));

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const tok = getCurrentToken();
  if (tok && url.searchParams.get('t') !== tok) {
    ws.send(JSON.stringify({ type: 'data', data: '\r\nUnauthorized WebSocket token.\r\n' }));
    return ws.close();
  }

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let closed = false;
  const send = (payload) => {
    if (!closed && ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
  };

  if (state.mode === 'local') {
    const bridgePath = path.join(__dirname, 'lib', 'pty_bridge.py');
    const cols = parseInt(url.searchParams.get('cols') || '80', 10) || 80;
    const rows = parseInt(url.searchParams.get('rows') || '24', 10) || 24;
    const reqProfileId = String(url.searchParams.get('profile') || profileStore.getActiveProfileId() || 'default');
    const profileHome = profileStore.getHomeDir(reqProfileId);
    const tmuxName = getTermSessionName(reqProfileId);
    const pathEnv = `${HOME_DIR}/.local/bin:${profileHome}/.local/bin:${process.env.PATH || ''}`;
    const termEnv = {
      ...process.env,
      HOME: profileHome,
      POCKET_PROFILE: reqProfileId,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      PTY_COLS: String(cols),
      PTY_ROWS: String(rows),
      PATH: pathEnv,
    };

    // Wrap shell inside persistent per-profile tmux session so app switches & WS drops keep agy login alive!
    const attachCmd = [
      `export HOME=${shQuote(profileHome)}`,
      `export POCKET_PROFILE=${shQuote(reqProfileId)}`,
      `export PATH=${shQuote(pathEnv)}`,
      'if command -v tmux >/dev/null 2>&1; then',
      `  tmux has-session -t ${shQuote(tmuxName)} 2>/dev/null || tmux new-session -d -s ${shQuote(tmuxName)} -c ${shQuote(WORKSPACE_ROOT)} "export HOME=${profileHome.replace(/"/g, '\\"')}; export PATH=${pathEnv.replace(/"/g, '\\"')}; exec /bin/bash -l"`,
      `  tmux set-option -t ${shQuote(tmuxName)} status off >/dev/null 2>&1 || true`,
      `  tmux set-option -t ${shQuote(tmuxName)} history-limit 5000 >/dev/null 2>&1 || true`,
      `  exec tmux attach-session -t ${shQuote(tmuxName)}`,
      'else',
      '  exec /bin/bash -i',
      'fi',
    ].join('\n');

    const proc = spawn('python3', [bridgePath, '/bin/bash', '-c', attachCmd], {
      cwd: WORKSPACE_ROOT,
      env: termEnv,
    });

    let lineBuf = '';
    proc.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop() || '';
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const msg = JSON.parse(l);
          if (msg.t === 'd') send({ type: 'data', data: msg.d });
          if (msg.t === 'e') { send({ type: 'exit', code: msg.c }); ws.close(); }
        } catch {}
      }
    });
    proc.stderr.on('data', (d) => send({ type: 'data', data: d.toString('utf8') }));
    proc.on('error', (err) => {
      send({ type: 'data', data: `\r\nPTY error: ${err.message}\r\n` });
      ws.close();
    });
    proc.on('close', () => {
      if (!closed) { send({ type: 'exit', code: 0 }); ws.close(); }
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (!proc.stdin.writable) return;
        if (msg.type === 'input') {
          proc.stdin.write(JSON.stringify({ t: 'i', d: msg.data }) + '\n');
        } else if (msg.type === 'resize') {
          proc.stdin.write(JSON.stringify({ t: 'r', r: msg.rows || 24, c: msg.cols || 80 }) + '\n');
        }
      } catch {}
    });

    ws.on('close', () => {
      closed = true;
      // Only terminates the attached client; tmux 'pocket-term' stays alive!
      try { proc.kill('SIGTERM'); } catch {}
    });
    return;
  }

  if (!state.ssh.connected || !state.ssh.client) {
    send({ type: 'data', data: '\r\n[Not connected to SSH yet. Open Connect settings.]\r\n' });
    return ws.close();
  }

  state.ssh.client.shell({ term: 'xterm-256color', cols: 80, rows: 24 }, (err, stream) => {
    if (err) {
      send({ type: 'data', data: `\r\nShell error: ${err.message}\r\n` });
      return ws.close();
    }
    stream.on('data', (d) => send({ type: 'data', data: d.toString('utf8') }));
    stream.stderr.on('data', (d) => send({ type: 'data', data: d.toString('utf8') }));
    stream.on('close', () => { send({ type: 'exit', code: 0 }); ws.close(); });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'input') stream.write(msg.data);
        if (msg.type === 'resize') stream.setWindow(msg.rows || 24, msg.cols || 80, 0, 0);
      } catch {}
    });
    ws.on('close', () => { closed = true; try { stream.end(); } catch {} });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Pocket AGY Codespaces v${SERVER_VERSION} running in [${state.mode}] mode at http://${HOST}:${PORT}`);
  console.log(`Workspace: ${WORKSPACE_ROOT} | Max concurrent ffmpeg jobs: ${MAX_CONCURRENT_JOBS}`);
  const tok = getCurrentToken();
  if (tok) console.log(`Token auth enabled (${tok.length} chars)`);
});

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down cleanly...`);
  try {
    for (const client of wss.clients) {
      try { client.terminate(); } catch {}
    }
    wss.close();
  } catch {}
  try {
    chatRuns.stopAll();
  } catch {}
  try {
    for (const j of jobQueue.list()) {
      if (j.status === 'running' || j.status === 'queued') jobQueue.cancel(j.id);
    }
  } catch {}
  try {
    server.close(() => process.exit(0));
  } catch {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
