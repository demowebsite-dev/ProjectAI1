'use strict';

const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

/**
 * Manages detached background `agy` chat runs so closing the phone screen,
 * losing 4G, or switching chats NEVER kills an in-flight agent task.
 */
class ChatRunManager {
  constructor({
    readSessions,
    writeSessions,
    getAgyBin,
    workspaceRoot,
    homeDir,
    shQuote,
    maxHistoryRuns = 30,
  }) {
    this.readSessions = readSessions;
    this.writeSessions = writeSessions;
    this.getAgyBin = getAgyBin;
    this.workspaceRoot = workspaceRoot;
    this.homeDir = homeDir;
    this.shQuote = shQuote;
    this.maxHistoryRuns = maxHistoryRuns;
    this.runs = new Map();
    this.order = [];
  }

  _serialize(run) {
    return {
      id: run.id,
      sessionId: run.sessionId,
      profileId: run.profileId || 'default',
      status: run.status,
      conversationId: run.conversationId || null,
      text: run.accText,
      tools: run.tools,
      error: run.error,
      code: run.code,
      eventCount: run.events.length,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    };
  }

  list() {
    return this.order
      .map((id) => this.runs.get(id))
      .filter(Boolean)
      .map((r) => this._serialize(r));
  }

  listActive() {
    return this.list().filter((r) => r.status === 'running');
  }

  get(runId) {
    const r = this.runs.get(runId);
    return r ? this._serialize(r) : null;
  }

  getRunObject(runId) {
    return this.runs.get(runId) || null;
  }

  findActiveBySession(sessionId) {
    for (const id of this.order) {
      const r = this.runs.get(id);
      if (r && r.sessionId === sessionId && r.status === 'running') {
        return r;
      }
    }
    return null;
  }

  _pushEvent(run, event, data) {
    const idx = run.events.length;
    const item = { id: idx, event, data };
    // Keep buffer bounded for ultra-long runs (keep latest 3000 events, track offset)
    if (run.events.length < 3000) {
      run.events.push(item);
    } else {
      run.events[run.events.length - 1] = item;
    }
    run.emitter.emit('event', item);
  }

  _trimOldRuns() {
    while (this.order.length > this.maxHistoryRuns) {
      const oldestId = this.order[this.order.length - 1];
      const oldest = this.runs.get(oldestId);
      if (!oldest || oldest.status === 'running') break;
      this.order.pop();
      this.runs.delete(oldestId);
    }
  }

  start({
    session,
    promptText,
    cliArgs,
    mode = 'local',
    profileHome = null,
    profileId = 'default',
    sshClient = null,
  }) {
    const existing = this.findActiveBySession(session.id);
    if (existing) {
      const err = new Error('This chat already has a task running. Wait or tap Stop first.');
      err.status = 409;
      err.activeRun = this._serialize(existing);
      throw err;
    }

    const run = {
      id: 'run_' + crypto.randomBytes(6).toString('hex'),
      sessionId: session.id,
      profileId: profileId || 'default',
      status: 'running',
      conversationId: session.conversationId || null,
      accText: '',
      tools: [],
      lineBuf: '',
      stderrBuf: '',
      sawJson: false,
      finalized: false,
      cancelled: false,
      error: false,
      code: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      events: [],
      emitter: new EventEmitter(),
      childProc: null,
      sshStream: null,
    };
    run.emitter.setMaxListeners(25);

    this.runs.set(run.id, run);
    this.order.unshift(run.id);
    this._trimOldRuns();

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const obj = JSON.parse(trimmed);
        run.sawJson = true;
        if (obj.event === 'init') {
          const cid = obj.init?.conversation_id || obj.conversation_id;
          if (cid) {
            run.conversationId = cid;
            this._pushEvent(run, 'init', { conversationId: cid, runId: run.id });
          }
          return;
        }
        if (obj.event === 'step_update') {
          const su = obj.step_update || obj;
          if (su.conversation_id) run.conversationId = su.conversation_id;
          if (su.step_type === 'tool') {
            const toolEntry = {
              name: su.tool_name || 'tool',
              state: su.state || 'ACTIVE',
              info: su.tool_info || null,
            };
            const existingIdx = run.tools.findIndex((t) => t.name === toolEntry.name && t.state === 'ACTIVE');
            if (existingIdx >= 0) run.tools[existingIdx] = toolEntry;
            else run.tools.push(toolEntry);
            this._pushEvent(run, 'tool', toolEntry);
          } else if (su.text_delta) {
            run.accText += su.text_delta;
            this._pushEvent(run, 'delta', { text: su.text_delta });
          }
          return;
        }
        if (obj.event === 'result') {
          const r = obj.result || obj;
          if (!run.accText && typeof r.response === 'string') {
            run.accText = r.response;
            this._pushEvent(run, 'delta', { text: r.response });
          }
          if (r.conversation_id) run.conversationId = r.conversation_id;
          this._pushEvent(run, 'meta', { usage: r.usage || null, duration: r.duration_seconds || null });
        }
      } catch {
        if (!run.sawJson) {
          const prefix = run.accText ? '\n' : '';
          run.accText += prefix + trimmed;
          this._pushEvent(run, 'delta', { text: prefix + trimmed });
        }
      }
    };

    const finalize = (code) => {
      if (run.finalized) return;
      run.finalized = true;
      if (run.lineBuf.trim()) {
        processLine(run.lineBuf);
        run.lineBuf = '';
      }
      const exitCode = run.cancelled ? 130 : (code ?? 0);
      let finalText = (run.accText || run.stderrBuf || 'No output returned by agy.').trim();
      if (run.cancelled && !/\[Stopped\]/i.test(finalText)) {
        finalText = finalText ? `${finalText}\n\n[Stopped by user]` : '[Stopped by user]';
      }
      const needsApproval = /cannot prompt for, so it was auto-denied|required the .* permission/i.test(finalText + '\n' + run.stderrBuf);

      run.status = run.cancelled ? 'cancelled' : (exitCode === 0 ? 'done' : 'error');
      run.code = exitCode;
      run.error = exitCode !== 0 && !run.cancelled;
      run.accText = finalText;
      run.finishedAt = new Date().toISOString();
      run.childProc = null;
      run.sshStream = null;

      const assistantMsg = {
        id: 'm_' + crypto.randomBytes(4).toString('hex'),
        role: 'assistant',
        text: finalText,
        tools: run.tools.length ? run.tools : undefined,
        needsApproval: needsApproval || undefined,
        error: run.error,
        cancelled: run.cancelled || undefined,
        runId: run.id,
        profileId: run.profileId || 'default',
        ts: run.finishedAt,
      };

      const latestSessions = this.readSessions();
      const target = latestSessions.find((s) => s.id === run.sessionId);
      if (target) {
        target.conversationId = run.conversationId || target.conversationId;
        target.updatedAt = run.finishedAt;
        target.messages.push(assistantMsg);
        if (target.messages.length === 2 && /^(Session |New Chat)/i.test(target.title || '')) {
          target.title = promptText.slice(0, 42);
        }
        this.writeSessions(latestSessions);
        this._pushEvent(run, 'done', { runId: run.id, message: assistantMsg, session: target, code: exitCode });
      } else {
        this._pushEvent(run, 'done', { runId: run.id, message: assistantMsg, session: null, code: exitCode });
      }
      this._trimOldRuns();
    };

    const handleStdout = (chunk) => {
      run.lineBuf += chunk.toString('utf8');
      const parts = run.lineBuf.split('\n');
      run.lineBuf = parts.pop() || '';
      parts.forEach(processLine);
    };

    if (mode === 'local') {
      const effectiveHome = profileHome || this.homeDir;
      const env = {
        ...process.env,
        HOME: effectiveHome,
        PATH: `${this.homeDir}/.local/bin:${effectiveHome}/.local/bin:${process.env.PATH || ''}`,
      };
      const proc = spawn(this.getAgyBin(), cliArgs, {
        cwd: this.workspaceRoot,
        env,
        detached: false,
      });
      run.childProc = proc;
      proc.stdout.on('data', handleStdout);
      proc.stderr.on('data', (chunk) => { run.stderrBuf += chunk.toString('utf8'); });
      proc.on('error', (err) => {
        run.stderrBuf += `Failed to launch agy: ${err.message}`;
        finalize(1);
      });
      proc.on('close', (code) => finalize(code ?? 0));
      return this._serialize(run);
    }

    if (!sshClient) {
      run.stderrBuf = 'SSH is not connected.';
      finalize(1);
      return this._serialize(run);
    }
    const homePrefix = profileHome ? `HOME=${this.shQuote(profileHome)} ` : '';
    const cmd = `export PATH="$HOME/.local/bin:$PATH"; cd "$HOME/workspace"; ${homePrefix}agy ${cliArgs.map(this.shQuote).join(' ')}`;
    sshClient.exec(cmd, (err, stream) => {
      if (err) {
        run.stderrBuf = err.message;
        return finalize(1);
      }
      run.sshStream = stream;
      stream.on('data', handleStdout);
      stream.stderr.on('data', (chunk) => { run.stderrBuf += chunk.toString('utf8'); });
      stream.on('close', (code) => finalize(code ?? 0));
    });
    return this._serialize(run);
  }

  stop(runId) {
    const run = this.runs.get(runId);
    if (!run) return null;
    if (run.status !== 'running') return this._serialize(run);
    run.cancelled = true;
    if (run.childProc) {
      try { run.childProc.kill('SIGTERM'); } catch {}
      const proc = run.childProc;
      setTimeout(() => {
        if (!run.finalized) {
          try { proc.kill('SIGKILL'); } catch {}
        }
      }, 2500).unref?.();
    }
    if (run.sshStream) {
      try { run.sshStream.close(); } catch {}
    }
    return this._serialize(run);
  }

  stopAll() {
    for (const id of this.order) {
      const r = this.runs.get(id);
      if (r && r.status === 'running') this.stop(id);
    }
  }

  attachSse(runId, req, res, fromIndex = 0) {
    const run = this.runs.get(runId);
    if (!run) {
      res.status(404).json({ error: 'Chat run not found or expired' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const startIdx = Math.max(0, Number.isFinite(fromIndex) ? fromIndex : 0);
    const writeEvent = (item) => {
      if (res.writableEnded) return;
      res.write(`id: ${item.id}\nevent: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`);
    };

    // Replay missed events starting from startIdx
    let sentDone = false;
    for (let i = startIdx; i < run.events.length; i++) {
      const item = run.events[i];
      writeEvent(item);
      if (item.event === 'done') sentDone = true;
    }

    if (sentDone || run.status !== 'running') {
      if (!sentDone) {
        writeEvent({
          id: run.events.length,
          event: 'done',
          data: {
            runId: run.id,
            code: run.code ?? 0,
            message: {
              role: 'assistant',
              text: run.accText,
              tools: run.tools.length ? run.tools : undefined,
              error: run.error,
              ts: run.finishedAt || new Date().toISOString(),
            },
            session: this.readSessions().find((s) => s.id === run.sessionId) || null,
          },
        });
      }
      if (!res.writableEnded) res.end();
      return;
    }

    // Keep mobile proxies / Tailscale happy while agy runs silent background tasks
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15000);

    const onEvent = (item) => {
      writeEvent(item);
      if (item.event === 'done') {
        cleanup();
        if (!res.writableEnded) res.end();
      }
    };

    const cleanup = () => {
      clearInterval(keepalive);
      run.emitter.removeListener('event', onEvent);
    };

    run.emitter.on('event', onEvent);
    // CRITICAL: closing the phone's HTTP stream only detaches the listener — NEVER kills agy!
    res.on('close', cleanup);
    req.on('aborted', cleanup);
  }
}

/**
 * Parses `agy conversations list` output (read-only CLI subcommand) into structured entries.
 */
function parseCliConversationsList(stdout) {
  const lines = String(stdout || '').split('\n');
  const results = [];
  const uuidRe = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^ID\s+/i.test(line) || /^-+$/.test(line) || /^pre-compact/i.test(line)) continue;
    const m = line.match(uuidRe);
    if (!m) continue;
    const id = m[1];
    // Split on 2+ spaces to preserve titles containing single spaces
    const cols = line.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    const size = cols[1] && /[\d.]+\s*(B|KB|KiB|MB|MiB|GB|GiB)/i.test(cols[1]) ? cols[1] : '';
    const statusIdx = cols.findIndex((c) => /^(active|idle)$/i.test(c));
    const status = statusIdx >= 0 ? cols[statusIdx].toLowerCase() : 'idle';
    const modified = statusIdx >= 2 ? cols[statusIdx - 1] : (cols[2] || '');
    const title = statusIdx >= 0 && cols.length > statusIdx + 1
      ? cols.slice(statusIdx + 1).join('  ')
      : (cols.length >= 2 && cols[cols.length - 1] !== id ? cols[cols.length - 1] : '(untitled)');
    results.push({ id, size, modified, status, title });
  }
  return results;
}

module.exports = { ChatRunManager, parseCliConversationsList };
