(() => {
  'use strict';

  // --- Bootstrap Token & Remote Server URL ---
  const urlMatch = (location.hash + '&' + location.search).match(/[?&#]t=([^&]+)/);
  if (urlMatch) {
    localStorage.setItem('pocket_token', decodeURIComponent(urlMatch[1]));
    history.replaceState(null, '', location.pathname);
  }

  const getServerBase = () => (localStorage.getItem('pocket_server_url') || '').replace(/\/+$/, '');
  const getToken = () => localStorage.getItem('pocket_token') || '';
  const apiUrl = (p) => `${getServerBase()}${p}`;
  const wsBase = () => {
    const base = getServerBase();
    if (base) return base.replace(/^http/i, 'ws');
    return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`;
  };

  // Auto-retry helper for transient mobile network switches (Wi-Fi <-> 4G)
  const apiFetch = async (p, opts = {}, retries = 1) => {
    const headers = { ...(opts.headers || {}) };
    if (getToken()) headers['X-Pocket-Token'] = getToken();
    try {
      const res = await fetch(apiUrl(p), { ...opts, headers });
      const isJson = (res.headers.get('content-type') || '').includes('application/json');
      const data = isJson ? await res.json() : await res.text();
      if (!res.ok) {
        const msg = typeof data === 'string' ? data : (data?.error || `HTTP ${res.status}`);
        const err = new Error(msg);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    } catch (err) {
      if (retries > 0 && (!err.status || err.status >= 502) && opts.method !== 'POST') {
        await new Promise((r) => setTimeout(r, 700));
        return apiFetch(p, opts, retries - 1);
      }
      throw err;
    }
  };

  const DEFAULT_SNIPPETS = [
    { id: 'sn1', label: 'Summarize uploads/', text: 'List all files in uploads/ and summarize them.' },
    { id: 'sn2', label: 'Analyze AI video bundle', text: 'Inspect the attached metadata.json, audio, and key frames and give me a detailed summary and highlights.' },
    { id: 'sn3', label: 'Check Codespace tools', text: 'Check disk space, uploads/ size vs 15 GB quota, RAM, CPUs, ffmpeg version, and agy version.' },
  ];

  const state = {
    status: null,
    sessions: [],
    activeSessionId: null,
    snippets: (() => {
      try {
        const s = JSON.parse(localStorage.getItem('pocket_snippets') || 'null');
        return Array.isArray(s) && s.length ? s : DEFAULT_SNIPPETS;
      } catch { return DEFAULT_SNIPPETS; }
    })(),
    currentPath: 'uploads',
    attachments: [],
    selectMode: false,
    selectedPaths: new Set(),
    editingPath: null,
    trimTargetPath: null,
    uploadAbort: null,
    jobs: [],
    jobsTimer: null,
    termWs: null,
    term: null,
    fitAddon: null,
    termRawTail: '',
    streamAbort: null,
    activeRuns: new Map(), // sessionId -> { runId, lastEventId, abortCtrl, liveMsg, reconnecting, retryTimer, stoppedByUser }
    profiles: [],
    activeProfileId: 'default',
    cliConvs: [],
    hubUrl: '',
    recognizing: false,
    recognition: null,
  };

  const $ = (id) => document.getElementById(id);

  const fmtBytes = (bytes = 0) => {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / 1024 ** i).toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
  };

  const escapeHtml = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let toastTimer = null;
  const toast = (msg) => {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
  };

  const notifyUser = (title, body) => {
    try {
      if (navigator.userActivation?.hasBeenActive !== false) navigator.vibrate?.(80);
    } catch {}
    if (window.PocketNative?.notify) {
      window.PocketNative.notify(title, body);
      return;
    }
    if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
      new Notification(title, { body });
    }
  };

  // --- Safe Markdown + Syntax Highlighting ---
  function renderMarkdown(text) {
    const raw = String(text || '');
    if (!window.marked || !window.DOMPurify) {
      return `<div class="md-body">${escapeHtml(raw).replace(/\n/g, '<br>')}</div>`;
    }
    const html = window.marked.parse(raw, { breaks: true, gfm: true });
    const safe = window.DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
    const wrap = document.createElement('div');
    wrap.className = 'md-body';
    wrap.innerHTML = safe;

    wrap.querySelectorAll('pre code').forEach((codeEl) => {
      const pre = codeEl.parentElement;
      const cls = codeEl.className || '';
      const langMatch = cls.match(/language-([\w+-]+)/);
      const lang = langMatch ? langMatch[1] : 'code';
      const plainCode = codeEl.textContent || '';
      if (window.hljs) {
        try { window.hljs.highlightElement(codeEl); } catch {}
      }
      const box = document.createElement('div');
      box.className = 'code-block-wrap';
      const head = document.createElement('div');
      head.className = 'code-block-head';
      head.innerHTML = `<span>${escapeHtml(lang)}</span><div class="code-block-actions"><button type="button" class="btn-xs copy-code-btn">Copy</button>${['bash', 'sh', 'shell', 'zsh'].includes(lang) ? '<button type="button" class="btn-xs run-code-btn">Run</button>' : ''}</div>`;
      head.querySelector('.copy-code-btn').addEventListener('click', () => {
        navigator.clipboard?.writeText(plainCode).then(() => toast('Code copied')).catch(() => toast('Copy blocked'));
      });
      head.querySelector('.run-code-btn')?.addEventListener('click', () => {
        switchTab('terminal');
        setTimeout(() => sendTermInput(plainCode.trim() + '\r'), 350);
      });
      pre.replaceWith(box);
      box.appendChild(head);
      box.appendChild(pre);
    });
    return wrap;
  }

  // --- Tabs ---
  const switchTab = (tab) => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
    if (tab === 'files') { loadFiles(state.currentPath); pollJobs(); }
    if (tab === 'terminal') { ensureXterm(); setTimeout(() => { fitXterm(); if (!state.termWs) connectTerminal(); }, 60); }
    if (tab === 'system') { refreshStatus(); loadDiskBreakdown(); }
    if (tab === 'hub') refreshHubStatus();
  };
  document.querySelectorAll('.tab-btn').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  // --- Drawer ---
  const openDrawer = () => { $('drawer').classList.add('open'); $('drawerBackdrop').classList.remove('hidden'); };
  const closeDrawer = () => { $('drawer').classList.remove('open'); $('drawerBackdrop').classList.add('hidden'); };
  $('menuBtn').addEventListener('click', openDrawer);
  $('closeDrawerBtn').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', closeDrawer);

  // --- GitHub Codespaces 1-Click Start / Stop Controller ---
  const GH_API = 'https://api.github.com';
  const csCfg = {
    getPat: () => localStorage.getItem('cs_gh_pat') || '',
    getName: () => localStorage.getItem('cs_name') || '',
    getDisplay: () => localStorage.getItem('cs_display_name') || localStorage.getItem('cs_name') || 'GitHub Codespace',
    getRepo: () => localStorage.getItem('cs_repo') || '',
    getCpus: () => parseInt(localStorage.getItem('cs_cpus') || '2', 10) || 2,
    getMemGb: () => parseInt(localStorage.getItem('cs_memory_gb') || '8', 10) || 8,
    getDiskGb: () => parseInt(localStorage.getItem('cs_storage_gb') || '32', 10) || 32,
    getAutoStart: () => localStorage.getItem('cs_auto_start') === '1',
    getStartedAt: () => parseInt(localStorage.getItem('cs_started_at') || '0', 10) || 0,
  };

  let csListCache = [];
  let csLiveState = null;
  let csPendingOp = null;
  let csServerReachable = false;
  let csBusy = false;
  let csElapsedTimer = null;
  let csPollTimer = null;
  let csTransitionState = null;
  let csTransitionSince = 0;
  let csLastErrorMsg = null;

  const TRANSITION_STATES = new Set([
    'Starting', 'ShuttingDown', 'Stopping', 'Rebuilding',
    'Provisioning', 'Queued', 'Awaiting', 'Updating',
    'Exporting', 'Archiving', 'Moved',
  ]);
  const STOPPING_STATES = new Set(['ShuttingDown', 'Stopping']);

  function isCsStuckShuttingDown() {
    if (!STOPPING_STATES.has(csLiveState)) return false;
    const elapsedSec = csTransitionSince ? Math.floor((Date.now() - csTransitionSince) / 1000) : 0;
    return elapsedSec >= 75 || (csPendingOp === false && elapsedSec >= 12);
  }

  function clearTransitionPoll() {
    if (csPollTimer) {
      clearTimeout(csPollTimer);
      csPollTimer = null;
    }
  }

  function trackTransition(nextState, pendingOp) {
    csPendingOp = typeof pendingOp === 'boolean' ? pendingOp : null;
    if (TRANSITION_STATES.has(nextState)) {
      if (csTransitionState !== nextState || !csTransitionSince) {
        csTransitionState = nextState;
        csTransitionSince = Date.now();
      }
    } else {
      csTransitionState = null;
      csTransitionSince = 0;
      csLastErrorMsg = null;
      clearTransitionPoll();
    }
  }

  function showStuckBanner(msg, { showStart = false, showGh = true } = {}) {
    $('pausedBannerText').textContent = msg;
    $('bannerStartBtn')?.classList.toggle('hidden', !showStart);
    $('bannerOpenGhLink')?.classList.toggle('hidden', !showGh);
    $('pausedBanner')?.classList.remove('hidden');
  }

  function hideBanner() {
    $('pausedBanner')?.classList.add('hidden');
    $('bannerStartBtn')?.classList.add('hidden');
    $('bannerOpenGhLink')?.classList.add('hidden');
  }

  function scheduleTransitionPoll() {
    clearTransitionPoll();
    if (csBusy || !csCfg.getPat() || !csCfg.getName()) return;
    if (!TRANSITION_STATES.has(csLiveState)) return;
    const elapsedSec = csTransitionSince ? Math.floor((Date.now() - csTransitionSince) / 1000) : 0;
    const delayMs = elapsedSec >= 90 ? 10000 : 4000;
    csPollTimer = setTimeout(async () => {
      if (csBusy || !TRANSITION_STATES.has(csLiveState)) return;
      const prev = csLiveState;
      const cs = await refreshCodespaceState(true);
      if (cs && cs.state === 'Shutdown' && STOPPING_STATES.has(prev)) {
        toast(`${csCfg.getDisplay()} stopped cleanly`);
      } else if (cs && cs.state === 'Available' && prev === 'Starting') {
        toast(`${csCfg.getDisplay()} is running`);
        await refreshStatus();
        await loadSessions();
      }
    }, delayMs);
  }

  function parseMachineSpecs(cs) {
    const m = cs?.machine || {};
    const cpus = m.cpus || 2;
    const memGb = m.memory_in_bytes ? Math.round(m.memory_in_bytes / 1073741824) : 8;
    const diskGb = m.storage_in_bytes ? Math.round(m.storage_in_bytes / 1073741824) : 32;
    return { cpus, memGb, diskGb, estHours: Math.floor(120 / Math.max(1, cpus)) };
  }

  function shortStateLabel(st) {
    if (st === 'Available') return 'On';
    if (st === 'Shutdown') return 'Off';
    if (st === 'ShuttingDown' || st === 'Stopping') return 'Stopping';
    if (st === 'Starting') return 'Starting';
    return st || '?';
  }

  function normalizeServerInput(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return { origin: null, token: null };
    if (/^[#?]?t=/.test(s)) return { origin: null, token: s.replace(/^[#?]?t=/, '') };
    if (s.includes('://')) {
      const u = new URL(s);
      const tm = (u.hash || '').match(/t=([^&]+)/) || (u.search || '').match(/t=([^&]+)/);
      return { origin: u.origin, token: tm ? decodeURIComponent(tm[1]) : null };
    }
    // Bare IPv4 / Tailscale MagicDNS / host:port (e.g. 100.73.102.18) -> http://host:4500
    if (/^(\d{1,3}\.){3}\d{1,3}(:\d+)?(\/.*)?$/.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(s) || /^localhost(:\d+)?(\/.*)?$/i.test(s)) {
      const withScheme = `http://${s}`;
      const u = new URL(withScheme);
      const hasExplicitPort = /:\d+/.test(s.split('/')[0]);
      const origin = hasExplicitPort ? u.origin : `http://${u.hostname}:4500`;
      const tm = (u.hash || '').match(/t=([^&]+)/) || (u.search || '').match(/t=([^&]+)/);
      return { origin, token: tm ? decodeURIComponent(tm[1]) : null };
    }
    return { origin: null, token: s };
  }

  async function ghCsFetch(path, opts = {}, patOverride = '') {
    const pat = patOverride || csCfg.getPat() || $('csPatInput')?.value.trim() || '';
    if (!pat) throw new Error('GitHub token not set');
    const res = await fetch(`${GH_API}${path}`, {
      ...opts,
      headers: {
        Authorization: `Bearer ${pat}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      if (res.status === 401) throw new Error('GitHub token invalid or expired');
      if (res.status === 403) throw new Error('GitHub token needs classic "codespace" scope');
      const msg = (data && typeof data === 'object' && data.message) ? data.message : `GitHub HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function updateSpecWarning(cpus) {
    const warn = $('csSpecWarn');
    if (!warn) return;
    if (cpus >= 4) {
      warn.textContent = `Heads up: ${cpus}-core burns your 120 free core-hours in ~${Math.floor(120 / cpus)} hrs/mo (2-core gives 60 hrs/mo).`;
      warn.classList.remove('hidden');
    } else {
      warn.classList.add('hidden');
    }
  }

  function populateCsSelect(list, selectedName) {
    const sel = $('csSelect');
    if (!sel) return;
    sel.innerHTML = '';
    if (!list.length) {
      sel.innerHTML = '<option value="">No codespaces found on account</option>';
      return;
    }
    list.forEach((cs) => {
      const sp = parseMachineSpecs(cs);
      const opt = document.createElement('option');
      opt.value = cs.name;
      const label = cs.display_name || cs.name;
      opt.textContent = `${label} · ${sp.cpus}c/${sp.memGb}G · ${sp.estHours}h (${shortStateLabel(cs.state)})`;
      if (cs.name === selectedName) opt.selected = true;
      sel.appendChild(opt);
    });
    const chosen = list.find((x) => x.name === (sel.value || selectedName)) || list[0];
    if (chosen) {
      sel.value = chosen.name;
      updateSpecWarning(parseMachineSpecs(chosen).cpus);
    }
  }

  function renderCsBar(statusTextOverride = null) {
    const pat = csCfg.getPat();
    const name = csCfg.getName();
    const setupBtn = $('csSetupBtn');
    const startBtn = $('csStartBtn');
    const stopBtn = $('csStopBtn');
    const refBtn = $('csRefreshBtn');
    const dot = $('csDot');

    if (!pat || !name) {
      dot.className = 'status-dot offline';
      $('csName').textContent = 'GitHub Codespace';
      $('csStateText').textContent = 'Link a GitHub token for 1-click Start / Stop';
      setupBtn.classList.remove('hidden');
      startBtn.classList.add('hidden');
      stopBtn.classList.add('hidden');
      refBtn.classList.add('hidden');
      $('bannerStartBtn')?.classList.add('hidden');
      return;
    }

    setupBtn.classList.add('hidden');
    refBtn.classList.remove('hidden');
    $('csName').textContent = csCfg.getDisplay();
    const cpus = csCfg.getCpus();
    const mem = csCfg.getMemGb();
    const hrs = Math.floor(120 / Math.max(1, cpus));
    const specsTag = `${cpus}c·${mem}GB·${hrs}h/mo`;

    const st = csLiveState || 'Unknown';
    if (csBusy) {
      dot.className = 'status-dot starting';
      $('csStateText').textContent = statusTextOverride || `${st}…`;
      startBtn.disabled = true;
      stopBtn.disabled = true;
      return;
    }
    startBtn.disabled = false;
    stopBtn.disabled = false;

    if (st === 'Available' || (csServerReachable && STOPPING_STATES.has(st))) {
      dot.className = 'status-dot online';
      const startedAt = csCfg.getStartedAt();
      const mins = startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 60000)) : null;
      const runTag = st === 'Available' ? (mins !== null ? `Running ${mins}m` : 'Running') : 'Online (GH syncing)';
      $('csStateText').textContent = statusTextOverride || `${runTag} · ${specsTag}`;
      startBtn.classList.add('hidden');
      stopBtn.classList.remove('hidden');
      $('bannerStartBtn')?.classList.add('hidden');
    } else if (TRANSITION_STATES.has(st)) {
      dot.className = 'status-dot starting';
      const elapsedSec = csTransitionSince ? Math.floor((Date.now() - csTransitionSince) / 1000) : 0;
      const pretty = st === 'ShuttingDown' ? 'Shutting down' : st;
      if (isCsStuckShuttingDown()) {
        $('csStateText').textContent = statusTextOverride || `Stuck stopping (${elapsedSec}s) · ${specsTag}`;
        startBtn.classList.remove('hidden');
        stopBtn.classList.add('hidden');
        showStuckBanner(csLastErrorMsg || `GitHub stuck on "${st}" (${elapsedSec}s). Tap Start/Retry, or open GitHub to check it.`, { showStart: true, showGh: true });
      } else {
        $('csStateText').textContent = statusTextOverride || `${pretty}… ${elapsedSec > 0 ? elapsedSec + 's ' : ''}· ${specsTag}`;
        startBtn.classList.add('hidden');
        stopBtn.classList.add('hidden');
        $('bannerStartBtn')?.classList.add('hidden');
      }
    } else {
      dot.className = 'status-dot offline';
      const label = st === 'Shutdown' ? 'Stopped' : st;
      $('csStateText').textContent = statusTextOverride || `${label} · ${specsTag}`;
      startBtn.classList.remove('hidden');
      stopBtn.classList.add('hidden');
      $('bannerStartBtn')?.classList.remove('hidden');
    }
  }

  function startUptimeTicker() {
    clearInterval(csElapsedTimer);
    csElapsedTimer = setInterval(() => {
      if ((csLiveState === 'Available' || TRANSITION_STATES.has(csLiveState)) && !csBusy) renderCsBar();
    }, 5000);
  }

  async function probeServerReachable() {
    if (!getServerBase()) return false;
    try {
      await apiFetch('/api/app-info', {}, 0);
      csServerReachable = true;
      return true;
    } catch {
      csServerReachable = false;
      return false;
    }
  }

  async function loadCodespacesList() {
    const btn = $('csLoadListBtn');
    const errBox = $('csErrorBox');
    errBox?.classList.add('hidden');
    const pat = $('csPatInput')?.value.trim();
    if (!pat) {
      if (errBox) { errBox.textContent = 'Paste a GitHub PAT with "codespace" scope first.'; errBox.classList.remove('hidden'); }
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Loading…';
    try {
      const data = await ghCsFetch('/user/codespaces', {}, pat);
      csListCache = Array.isArray(data?.codespaces) ? data.codespaces : [];
      populateCsSelect(csListCache, csCfg.getName());
      toast(`Found ${csListCache.length} codespace(s)`);
    } catch (err) {
      if (errBox) { errBox.textContent = err.message; errBox.classList.remove('hidden'); }
      toast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Load My Codespaces';
    }
  }

  async function refreshCodespaceState(silent = true) {
    if (!csCfg.getPat() || !csCfg.getName()) {
      clearTransitionPoll();
      renderCsBar();
      return null;
    }
    try {
      const cs = await ghCsFetch(`/user/codespaces/${encodeURIComponent(csCfg.getName())}`);
      csLiveState = cs?.state || 'Unknown';
      trackTransition(csLiveState, cs?.pending_operation);
      const sp = parseMachineSpecs(cs);
      localStorage.setItem('cs_cpus', String(sp.cpus));
      localStorage.setItem('cs_memory_gb', String(sp.memGb));
      localStorage.setItem('cs_storage_gb', String(sp.diskGb));
      if (cs?.display_name) localStorage.setItem('cs_display_name', cs.display_name);
      if (cs?.repository?.full_name) localStorage.setItem('cs_repo', cs.repository.full_name);
      if (csLiveState === 'Available') {
        csServerReachable = true;
        if (!csCfg.getStartedAt()) localStorage.setItem('cs_started_at', String(Date.now()));
        hideBanner();
        startUptimeTicker();
      } else if (STOPPING_STATES.has(csLiveState)) {
        // Check if container is actually still answering Tailscale while GitHub reports ShuttingDown
        if (getServerBase()) await probeServerReachable();
        startUptimeTicker();
        scheduleTransitionPoll();
      } else if (TRANSITION_STATES.has(csLiveState)) {
        startUptimeTicker();
        scheduleTransitionPoll();
      } else {
        csServerReachable = false;
        localStorage.removeItem('cs_started_at');
        if (csLiveState === 'Shutdown') clearTransitionPoll();
      }
      renderCsBar();
      return cs;
    } catch (err) {
      if (!silent) toast(err.message);
      renderCsBar(`API error: ${err.message}`);
      return null;
    }
  }

  async function startSelectedCodespace({ auto = false } = {}) {
    if (csBusy) return;
    const name = csCfg.getName();
    if (!csCfg.getPat() || !name) {
      openConnect();
      return;
    }
    if (!auto) sessionStorage.removeItem('cs_user_stopped');
    clearTransitionPoll();
    csBusy = true;
    const t0 = Date.now();
    const sec = () => Math.max(0, Math.round((Date.now() - t0) / 1000));
    hideBanner();
    $('csStartBtn').classList.add('hidden');
    $('csStopBtn').classList.add('hidden');
    renderCsBar(`${auto ? 'Auto-starting' : 'Starting'} container… 0s`);

    try {
      // If GitHub is still actively shutting down (not wedged), wait cleanly before calling /start
      if (STOPPING_STATES.has(csLiveState) && csPendingOp !== false) {
        let settled = false;
        for (let i = 0; i < 15; i++) {
          renderCsBar(`Waiting for previous stop… ${sec()}s`);
          const cur = await ghCsFetch(`/user/codespaces/${encodeURIComponent(name)}`);
          csLiveState = cur?.state || csLiveState;
          trackTransition(csLiveState, cur?.pending_operation);
          if (csLiveState === 'Shutdown' || csLiveState === 'Available') {
            settled = true;
            break;
          }
          if (csPendingOp === false && i >= 3) break;
          await new Promise((r) => setTimeout(r, 4000));
        }
        if (csLiveState === 'Available') {
          if (await probeServerReachable()) {
            toast(`${csCfg.getDisplay()} is already online!`);
            return;
          }
        }
        if (!settled && STOPPING_STATES.has(csLiveState)) {
          throw new Error('GitHub is still shutting down this codespace. Check github.com/codespaces or try again in a minute.');
        }
      }

      if (csLiveState !== 'Available') {
        try {
          await ghCsFetch(`/user/codespaces/${encodeURIComponent(name)}/start`, { method: 'POST' });
          csLiveState = 'Starting';
          trackTransition('Starting', true);
        } catch (startErr) {
          if (startErr.status === 409) {
            // GitHub returns 409 either when already running OR when wedged in ShuttingDown!
            if (await probeServerReachable()) {
              csLiveState = 'Available';
              trackTransition('Available', false);
              toast(`${csCfg.getDisplay()} is already online!`);
              return;
            }
            const cur = await ghCsFetch(`/user/codespaces/${encodeURIComponent(name)}`).catch(() => null);
            if (cur?.state) {
              csLiveState = cur.state;
              trackTransition(csLiveState, cur.pending_operation);
            }
            if (STOPPING_STATES.has(csLiveState)) {
              throw new Error('GitHub backend stuck in ShuttingDown (HTTP 409). Open GitHub Codespaces to recover or recreate it.');
            }
            if (csLiveState !== 'Available' && csLiveState !== 'Starting') throw startErr;
          } else {
            throw startErr;
          }
        }
      }

      // Phase 1: Wait until GitHub reports Available (max ~120s)
      let ready = csLiveState === 'Available';
      for (let i = 0; !ready && i < 30; i++) {
        await new Promise((r) => setTimeout(r, 4000));
        renderCsBar(`Starting container… ${sec()}s`);
        const cs = await ghCsFetch(`/user/codespaces/${encodeURIComponent(name)}`);
        csLiveState = cs?.state || csLiveState;
        trackTransition(csLiveState, cs?.pending_operation);
        if (csLiveState === 'Available') {
          ready = true;
          localStorage.setItem('cs_started_at', String(Date.now()));
          startUptimeTicker();
          break;
        }
        if (csLiveState === 'Shutdown') {
          throw new Error('Codespace stopped unexpectedly during startup');
        }
        if (STOPPING_STATES.has(csLiveState) && csPendingOp === false && i >= 4) {
          throw new Error('GitHub backend stuck in ShuttingDown. Open GitHub Codespaces to check or recreate it.');
        }
      }
      if (!ready) throw new Error('Timed out waiting for GitHub Codespace to boot');

      // Phase 2: Wait until Pocket AGY CS answers on Tailscale URL (max ~90s)
      if (getServerBase()) {
        let appUp = false;
        for (let i = 0; i < 30; i++) {
          renderCsBar(`Connecting Tailscale & Pocket AGY… ${sec()}s`);
          try {
            await apiFetch('/api/app-info', {}, 0);
            appUp = true;
            csServerReachable = true;
            break;
          } catch (err) {
            if (err.status === 401) {
              throw new Error('Server online, but Access Token did not match POCKET_ACCESS_TOKEN');
            }
          }
          await new Promise((r) => setTimeout(r, 3000));
        }
        if (!appUp) {
          csServerReachable = false;
          toast('Codespace running, but Tailscale URL unreachable — check Tailscale app on phone');
        } else {
          toast(`${csCfg.getDisplay()} ready in ${sec()}s!`);
          notifyUser('Codespace ready', `${csCfg.getDisplay()} is online.`);
        }
      } else {
        toast(`${csCfg.getDisplay()} started — now set Tailscale URL in Setup`);
      }
    } catch (err) {
      csLastErrorMsg = err.message;
      toast(err.message);
      showStuckBanner(err.message, {
        showStart: csLiveState === 'Shutdown' || isCsStuckShuttingDown(),
        showGh: /github|shuttingdown|stuck|409|timed out/i.test(err.message),
      });
    } finally {
      csBusy = false;
      renderCsBar();
      if (TRANSITION_STATES.has(csLiveState)) scheduleTransitionPoll();
      await refreshStatus();
      await loadSessions();
    }
  }

  async function stopSelectedCodespace() {
    if (csBusy) return;
    const name = csCfg.getName();
    if (!csCfg.getPat() || !name) return;
    if (!confirm(`Stop "${csCfg.getDisplay()}" now to save your monthly free hours?`)) return;
    sessionStorage.setItem('cs_user_stopped', '1');
    clearTransitionPoll();
    csBusy = true;
    const t0 = Date.now();
    const sec = () => Math.max(0, Math.round((Date.now() - t0) / 1000));
    csLiveState = 'ShuttingDown';
    trackTransition('ShuttingDown', true);
    renderCsBar('Stopping codespace… 0s');
    try {
      await ghCsFetch(`/user/codespaces/${encodeURIComponent(name)}/stop`, { method: 'POST' });
      if (state.termWs) { try { state.termWs.close(); } catch {} state.termWs = null; }
      csServerReachable = false;
      $('statusDot').className = 'status-dot offline';
      $('hostSubtitle').textContent = 'Stopping codespace…';

      // Poll honestly until GitHub confirms Shutdown (max ~75s before handing off to stuck banner/background poll)
      let stopped = false;
      for (let i = 0; i < 25; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        renderCsBar(`Stopping codespace… ${sec()}s`);
        const cur = await ghCsFetch(`/user/codespaces/${encodeURIComponent(name)}`);
        csLiveState = cur?.state || csLiveState;
        trackTransition(csLiveState, cur?.pending_operation);
        if (csLiveState === 'Shutdown') {
          stopped = true;
          break;
        }
        if (STOPPING_STATES.has(csLiveState) && csPendingOp === false && sec() >= 15) {
          break;
        }
      }
      if (stopped) {
        localStorage.removeItem('cs_started_at');
        $('hostSubtitle').textContent = 'Codespace stopped';
        hideBanner();
        toast('Codespace stopped — free hours saved');
      } else {
        showStuckBanner(`Still "${csLiveState}" after ${sec()}s — checking automatically or open GitHub.`, { showStart: false, showGh: true });
      }
    } catch (err) {
      toast(err.message);
      await refreshCodespaceState(true);
    } finally {
      csBusy = false;
      renderCsBar();
      if (TRANSITION_STATES.has(csLiveState)) scheduleTransitionPoll();
    }
  }

  // --- Connect Modal ---
  const openConnect = () => {
    $('connectModal').classList.remove('hidden');
    $('csErrorBox')?.classList.add('hidden');
    $('csPatInput').value = csCfg.getPat();
    $('csAutoStartChk').checked = csCfg.getAutoStart();
    if (csCfg.getName() && !csListCache.length) {
      populateCsSelect([{
        name: csCfg.getName(),
        display_name: csCfg.getDisplay(),
        repository: { name: (csCfg.getRepo().split('/')[1] || csCfg.getRepo()) },
        state: csLiveState || 'Saved',
        machine: {
          cpus: csCfg.getCpus(),
          memory_in_bytes: csCfg.getMemGb() * 1073741824,
          storage_in_bytes: csCfg.getDiskGb() * 1073741824,
        },
      }], csCfg.getName());
    }
    $('remoteUrlInput').value = getServerBase() || (location.protocol.startsWith('http') && location.hostname !== 'localhost' ? location.origin : '');
    $('remoteTokenInput').value = getToken();
  };
  const closeConnect = () => $('connectModal').classList.add('hidden');
  $('connectBtn').addEventListener('click', openConnect);
  $('csSetupBtn').addEventListener('click', openConnect);
  $('openConnectFromDrawer').addEventListener('click', () => { closeDrawer(); openConnect(); });
  $('closeConnectModal').addEventListener('click', closeConnect);
  $('csLoadListBtn').addEventListener('click', loadCodespacesList);
  $('csSelect').addEventListener('change', () => {
    const cs = csListCache.find((x) => x.name === $('csSelect').value);
    if (cs) updateSpecWarning(parseMachineSpecs(cs).cpus);
  });
  $('csStartBtn').addEventListener('click', () => startSelectedCodespace());
  $('bannerStartBtn').addEventListener('click', () => startSelectedCodespace());
  $('csStopBtn').addEventListener('click', stopSelectedCodespace);
  $('csRefreshBtn').addEventListener('click', () => refreshCodespaceState(false));

  $('remoteServerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('csErrorBox');
    errBox?.classList.add('hidden');

    const pat = $('csPatInput').value.trim();
    const chosenName = $('csSelect').value;
    const rawUrl = $('remoteUrlInput').value.trim();
    const rawTok = $('remoteTokenInput').value.trim().replace(/^[#?]?t=/, '');

    if (!pat && !rawUrl && !rawTok) {
      if (errBox) { errBox.textContent = 'Enter a GitHub PAT or your Tailscale Server URL.'; errBox.classList.remove('hidden'); }
      return;
    }

    try {
      if (pat) {
        localStorage.setItem('cs_gh_pat', pat);
      } else {
        localStorage.removeItem('cs_gh_pat');
      }
      localStorage.setItem('cs_auto_start', $('csAutoStartChk').checked ? '1' : '0');

      if (chosenName) {
        const chosen = csListCache.find((x) => x.name === chosenName);
        localStorage.setItem('cs_name', chosenName);
        if (chosen) {
          const sp = parseMachineSpecs(chosen);
          localStorage.setItem('cs_display_name', chosen.display_name || chosen.name);
          localStorage.setItem('cs_repo', chosen.repository?.full_name || '');
          localStorage.setItem('cs_cpus', String(sp.cpus));
          localStorage.setItem('cs_memory_gb', String(sp.memGb));
          localStorage.setItem('cs_storage_gb', String(sp.diskGb));
          csLiveState = chosen.state || csLiveState;
          trackTransition(csLiveState, chosen.pending_operation);
        }
      }

      const norm = normalizeServerInput(rawUrl);
      if (norm.origin) localStorage.setItem('pocket_server_url', norm.origin);
      if (norm.token) localStorage.setItem('pocket_token', norm.token);
      if (rawTok) localStorage.setItem('pocket_token', rawTok);
      $('remoteUrlInput').value = getServerBase();

      window.PocketNative?.saveConfig?.(getServerBase(), getToken());
      closeConnect();
      renderCsBar();
      toast('Saved Codespace & Tailscale settings');
      await refreshCodespaceState(true);
      await refreshStatus();
      await loadProfiles();
      await loadSessions();
      if (state.termWs) { try { state.termWs.close(); } catch {} state.termWs = null; }
      if ($('tab-terminal').classList.contains('active')) connectTerminal();
    } catch (err) {
      if (errBox) { errBox.textContent = `Invalid URL: ${err.message}`; errBox.classList.remove('hidden'); }
      toast(`Invalid URL: ${err.message}`);
    }
  });

  $('clearRemoteUrlBtn').addEventListener('click', async () => {
    localStorage.removeItem('pocket_server_url');
    $('remoteUrlInput').value = '';
    csServerReachable = false;
    closeConnect();
    await refreshStatus();
  });

  $('openHostedUiBtn').addEventListener('click', () => {
    const base = getServerBase();
    const tok = getToken();
    if (!base) return toast('Save your Tailscale Server URL first');
    location.href = tok ? `${base}/#t=${encodeURIComponent(tok)}` : base;
  });

  $('retryConnBtn').addEventListener('click', async () => {
    csLastErrorMsg = null;
    hideBanner();
    await refreshCodespaceState(false);
    await refreshStatus();
    await loadSessions();
  });

  // --- Status & 15 GB-Month Quota Guard ---
  async function refreshStatus() {
    try {
      const s = await apiFetch('/api/status');
      state.status = s;
      csServerReachable = true;
      hideBanner();
      const online = Boolean(s.connected);
      $('statusDot').className = `status-dot ${online ? 'online' : 'offline'}`;
      $('hostSubtitle').textContent = online ? `${s.cpus}c·${Math.round(s.mem.total / 1073741824)}GB · ${s.host}` : 'Not connected';
      $('connectBtn').textContent = online ? 'Settings' : 'Connect';

      if (online) {
        if (STOPPING_STATES.has(csLiveState)) renderCsBar();
        const pct = s.disk.total ? Math.round((s.disk.used / s.disk.total) * 100) : 0;
        const diskStr = `${(s.disk.used / 1073741824).toFixed(1)}/${(s.disk.total / 1073741824).toFixed(1)} GB`;
        const cs = s.codespaces || {};
        const quotaBytes = cs.freeStorageQuotaBytes || 15 * 1073741824;
        const uploadsBytes = cs.uploadsUsedBytes || 0;
        const uploadsGb = (uploadsBytes / 1073741824).toFixed(2);
        const quotaGb = Math.round(quotaBytes / 1073741824);
        const quotaPct = Math.min(100, Math.round((uploadsBytes / quotaBytes) * 100));

        $('diskChip').textContent = `${uploadsGb}/${quotaGb} GB`;
        $('diskChip').className = `stat-chip ${s.diskLevel !== 'ok' ? s.diskLevel : ''}`;
        $('statCpu').textContent = `${s.cpus} vCPU · ${s.arch}`;
        $('statRam').textContent = `${fmtBytes(s.mem.used)} / ${fmtBytes(s.mem.total)}`;
        $('statDisk').textContent = `${diskStr} (${pct}%)`;
        if ($('statUploads')) $('statUploads').textContent = `${uploadsGb} / ${quotaGb} GB (${quotaPct}%)`;
        if ($('statHours')) $('statHours').textContent = `${cs.estMonthlyHours || Math.floor(120 / Math.max(1, s.cpus))} hrs/mo (${s.cpus}c)`;
        if ($('statConcurrency')) $('statConcurrency').textContent = `${s.maxConcurrentJobs || 1} (${s.cpus <= 2 ? '2-core safe' : 'multi-core'})`;
        $('diskMeterFill').style.width = `${Math.max(pct, quotaPct)}%`;
        $('diskMeterFill').className = `progress-fill ${s.diskLevel !== 'ok' ? s.diskLevel : ''}`;
        $('statAgy').textContent = s.agyInstalled ? (s.agyVersion || 'Installed') : 'Missing';
        $('statFfmpeg').textContent = `${s.ffmpegInstalled ? 'ffmpeg OK' : 'no ffmpeg'} · ${s.whisperInstalled ? 'whisper OK' : 'no whisper'}`;
        $('statVersion').textContent = `v${s.version || '0.1.2-cs'}`;
        if (s.activeJobs > 0) startJobPolling();
      }
    } catch (err) {
      csServerReachable = false;
      $('statusDot').className = 'status-dot offline';
      const msg = String(err.message || '');
      if (/unauthorized/i.test(msg) || err.status === 401) {
        $('hostSubtitle').textContent = 'Access token mismatch';
        if (!getToken()) openConnect();
      } else if (csCfg.getPat() && csCfg.getName() && csLiveState === 'Shutdown') {
        $('hostSubtitle').textContent = 'Codespace stopped';
        showStuckBanner(`${csCfg.getDisplay()} is stopped — tap Start Now to wake it.`, { showStart: true, showGh: false });
      } else if (csCfg.getPat() && csCfg.getName() && isCsStuckShuttingDown()) {
        $('hostSubtitle').textContent = 'Codespace stuck stopping';
        renderCsBar();
      } else if (csCfg.getPat() && csCfg.getName() && STOPPING_STATES.has(csLiveState)) {
        $('hostSubtitle').textContent = 'Stopping codespace…';
      } else if (!getServerBase() && location.hostname === 'localhost') {
        $('hostSubtitle').textContent = 'Tap Connect to set up';
      } else {
        $('hostSubtitle').textContent = 'Offline — check Start & Tailscale';
        if (getServerBase() && !csBusy) {
          showStuckBanner('Cannot reach server — ensure codespace is started and Tailscale is ON.', { showStart: false, showGh: Boolean(csCfg.getPat()) });
        }
      }
    }
  }

  async function loadDiskBreakdown() {
    try {
      const r = await apiFetch('/api/files/disk-breakdown');
      const box = $('diskBreakdown');
      box.innerHTML = (r.items || []).slice(0, 6).map((i) =>
        `<div style="display:flex;justify-content:space-between;"><span>${i.isDir ? '📁 ' : ''}${escapeHtml(i.name)}</span><span>${fmtBytes(i.size)}</span></div>`
      ).join('') || '<span>Workspace empty</span>';
    } catch {}
  }

  // --- Multi-Account Profiles (isolated HOME dirs, shared workspace) ---
  function getProfileLabel(id) {
    const p = state.profiles.find((x) => x.id === id);
    return p ? p.label : (id === 'default' || !id ? 'Default' : id);
  }

  function renderProfiles() {
    const list = $('profilesList');
    const sel = $('profileSelect');
    const pill = $('termProfilePill');
    const cliLbl = $('cliProfileLabel');
    const activeId = state.activeProfileId || 'default';
    if (pill) pill.textContent = getProfileLabel(activeId);
    if (cliLbl) cliLbl.textContent = getProfileLabel(activeId);

    if (sel) {
      sel.innerHTML = '';
      const items = state.profiles.length ? state.profiles : [{ id: 'default', label: 'Default', isDefault: true }];
      items.forEach((p) => {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.signedInHint ? `${p.label} ✓` : p.label;
        if (p.id === activeId) opt.selected = true;
        sel.appendChild(opt);
      });
      const addOpt = document.createElement('option');
      addOpt.value = '__add__';
      addOpt.textContent = '+ Add Account…';
      sel.appendChild(addOpt);
    }

    if (!list) return;
    list.innerHTML = '';
    const items = state.profiles.length ? state.profiles : [{ id: 'default', label: 'Default', isDefault: true }];
    items.forEach((p) => {
      const row = document.createElement('div');
      row.className = `drawer-item ${p.id === activeId ? 'active' : ''}`;
      row.innerHTML = `
        <div class="drawer-item-left">
          <span class="status-dot ${p.signedInHint ? 'online' : ''}" style="width:7px;height:7px;"></span>
          <span>${escapeHtml(p.label)}</span>
        </div>
        ${p.isDefault ? '' : '<button class="drawer-del" title="Remove account">&times;</button>'}`;
      row.addEventListener('click', (e) => {
        if (e.target.classList.contains('drawer-del')) return;
        switchProfile(p.id);
        closeDrawer();
      });
      row.querySelector('.drawer-del')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete account profile "${p.label}" and its saved login?`)) return;
        try {
          const r = await apiFetch(`/api/profiles/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
          state.profiles = r.profiles || [];
          state.activeProfileId = r.activeProfileId || 'default';
          renderProfiles();
          toast(`Removed ${p.label}`);
          if (state.termWs) { try { state.termWs.close(); } catch {} state.termWs = null; }
        } catch (err) { toast(err.message); }
      });
      list.appendChild(row);
    });
  }

  async function loadProfiles() {
    try {
      const r = await apiFetch('/api/profiles');
      state.profiles = r.profiles || [];
      state.activeProfileId = r.activeProfileId || 'default';
      renderProfiles();
    } catch {}
  }

  async function switchProfile(profileId, { openTermLogin = false } = {}) {
    if (profileId === '__add__') return addNewProfileFlow();
    try {
      const r = await apiFetch('/api/profiles/active', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId }),
      });
      state.profiles = r.profiles || [];
      state.activeProfileId = r.activeProfileId || 'default';
      renderProfiles();
      if (state.termWs) { try { state.termWs.close(); } catch {} state.termWs = null; }
      toast(`Active account: ${getProfileLabel(state.activeProfileId)}`);
      if (openTermLogin) {
        switchTab('terminal');
        setTimeout(() => connectTerminal(() => sendTermInput('agy login\r')), 250);
      } else if ($('tab-terminal').classList.contains('active')) {
        connectTerminal();
      }
    } catch (err) {
      toast(err.message);
      renderProfiles();
    }
  }

  async function addNewProfileFlow() {
    const label = prompt('New account label (e.g. Work, Personal, Gmail2):');
    if (!label || !label.trim()) { renderProfiles(); return; }
    try {
      const r = await apiFetch('/api/profiles', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: label.trim() }),
      });
      state.profiles = r.profiles || [];
      state.activeProfileId = r.activeProfileId || r.profile?.id || 'default';
      renderProfiles();
      toast(`Created "${label.trim()}" — run agy login in Term`);
      if (confirm(`Sign in to "${label.trim()}" now in the Terminal tab?`)) {
        switchTab('terminal');
        if (state.termWs) { try { state.termWs.close(); } catch {} state.termWs = null; }
        setTimeout(() => connectTerminal(() => sendTermInput('agy login\r')), 250);
      }
    } catch (err) {
      toast(err.message);
      renderProfiles();
    }
  }

  $('addProfileBtn')?.addEventListener('click', addNewProfileFlow);
  $('profileSelect')?.addEventListener('change', (e) => switchProfile(e.target.value));

  // --- Sessions, Chats Modal, CLI Import & Saved Prompts ---
  const getActiveSession = () => state.sessions.find((s) => s.id === state.activeSessionId) || state.sessions[0];

  function countRunningSessions() {
    const ids = new Set();
    state.sessions.forEach((s) => { if (s.running && s.activeRunId) ids.add(s.id); });
    state.activeRuns.forEach((_v, k) => ids.add(k));
    return ids.size;
  }

  function isSessionRunning(sessionId) {
    if (state.activeRuns.has(sessionId)) return true;
    const s = state.sessions.find((x) => x.id === sessionId);
    return Boolean(s && s.running && s.activeRunId);
  }

  function updateComposerButtons() {
    const s = getActiveSession();
    const running = s ? state.activeRuns.has(s.id) : false;
    $('sendBtn').classList.toggle('hidden', running);
    $('stopBtn').classList.toggle('hidden', !running);
    const runCount = countRunningSessions();
    const badge = $('runningChatsBadge');
    if (badge) {
      badge.textContent = `${runCount} live`;
      badge.classList.toggle('hidden', runCount === 0);
    }
    $('activeRunDot')?.classList.toggle('hidden', !s || !isSessionRunning(s.id));
  }

  async function loadSessions() {
    try {
      const sessions = await apiFetch('/api/sessions');
      state.sessions = sessions;
      if (!state.activeSessionId || !sessions.some((s) => s.id === state.activeSessionId)) {
        state.activeSessionId = sessions[0]?.id || null;
      }
      renderDrawer();
      renderChatsModalList();
      renderChat();
      reattachRunningSessions();
    } catch {}
  }

  function saveSnippets() {
    localStorage.setItem('pocket_snippets', JSON.stringify(state.snippets));
  }

  async function createNewSession({ closeModal = false, closeNav = false } = {}) {
    const s = await apiFetch('/api/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `New Chat ${state.sessions.length + 1}`,
        profileId: state.activeProfileId || 'default',
      }),
    });
    state.sessions.unshift(s);
    state.activeSessionId = s.id;
    renderDrawer();
    renderChatsModalList();
    renderChat();
    if (closeModal) $('chatsModal')?.classList.add('hidden');
    if (closeNav) closeDrawer();
    switchTab('chat');
    $('chatInput')?.focus();
  }

  async function renameSessionFlow(s) {
    const next = prompt('Rename chat:', s.title);
    if (!next || !next.trim() || next.trim() === s.title) return;
    try {
      const updated = await apiFetch(`/api/sessions/${s.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: next.trim() }),
      });
      const idx = state.sessions.findIndex((x) => x.id === s.id);
      if (idx >= 0) state.sessions[idx] = updated;
      renderDrawer();
      renderChatsModalList();
      renderChat();
      toast('Chat renamed');
    } catch (err) { toast(err.message); }
  }

  async function deleteSessionFlow(s) {
    if (isSessionRunning(s.id) && !confirm(`"${s.title}" is running in the background. Stop and delete it?`)) return;
    const entry = state.activeRuns.get(s.id);
    if (entry) {
      entry.stoppedByUser = true;
      clearTimeout(entry.retryTimer);
      try { entry.abortCtrl?.abort(); } catch {}
      state.activeRuns.delete(s.id);
    }
    const r = await apiFetch(`/api/sessions/${s.id}`, { method: 'DELETE' });
    state.sessions = r.sessions;
    if (!state.sessions.some((x) => x.id === state.activeSessionId)) state.activeSessionId = state.sessions[0]?.id;
    renderDrawer();
    renderChatsModalList();
    renderChat();
  }

  function renderDrawer() {
    const sList = $('sessionsList');
    sList.innerHTML = '';
    state.sessions.forEach((s) => {
      const running = isSessionRunning(s.id);
      const row = document.createElement('div');
      row.className = `drawer-item ${s.id === state.activeSessionId ? 'active' : ''}`;
      row.innerHTML = `
        <div class="drawer-item-left">
          ${running ? '<span class="status-dot running" style="width:7px;height:7px;"></span>' : ''}
          <span>${escapeHtml(s.title)}</span>
        </div>
        <button class="drawer-del" title="Delete">&times;</button>`;
      row.addEventListener('click', (e) => {
        if (e.target.classList.contains('drawer-del')) return;
        state.activeSessionId = s.id;
        renderDrawer(); renderChat(); closeDrawer(); switchTab('chat');
      });
      row.querySelector('.drawer-del').addEventListener('click', async (e) => {
        e.stopPropagation();
        await deleteSessionFlow(s);
      });
      sList.appendChild(row);
    });

    const snList = $('snippetsList');
    snList.innerHTML = '';
    state.snippets.forEach((sn) => {
      const row = document.createElement('div');
      row.className = 'drawer-item';
      row.innerHTML = `<span>${escapeHtml(sn.label)}</span><button class="drawer-del" title="Remove">&times;</button>`;
      row.addEventListener('click', (e) => {
        if (e.target.classList.contains('drawer-del')) return;
        $('chatInput').value = sn.text;
        closeDrawer();
        switchTab('chat');
        $('chatInput').focus();
      });
      row.querySelector('.drawer-del').addEventListener('click', (e) => {
        e.stopPropagation();
        state.snippets = state.snippets.filter((x) => x.id !== sn.id);
        saveSnippets();
        renderDrawer();
      });
      snList.appendChild(row);
    });
  }

  function renderChatsModalList() {
    const list = $('chatsModalList');
    if (!list) return;
    const q = ($('chatSearchInput')?.value || '').trim().toLowerCase();
    const filtered = state.sessions.filter((s) =>
      !q || s.title.toLowerCase().includes(q) || (s.conversationId || '').toLowerCase().includes(q)
    );
    list.innerHTML = '';
    if (!filtered.length) {
      list.innerHTML = '<small class="helper-text">No matching chats.</small>';
      return;
    }
    filtered.forEach((s) => {
      const running = isSessionRunning(s.id);
      const prof = getProfileLabel(s.profileId);
      const row = document.createElement('div');
      row.className = `chat-row ${s.id === state.activeSessionId ? 'active' : ''}`;
      row.innerHTML = `
        <div class="chat-row-main">
          <div class="chat-row-title-line">
            ${running ? '<span class="status-dot running" style="width:7px;height:7px;"></span>' : ''}
            <span class="chat-row-title">${escapeHtml(s.title)}</span>
          </div>
          <span class="chat-row-meta">${s.messages?.length || 0} msgs · ${escapeHtml(prof)}${s.conversationId ? ' · Linked' : ''}${running ? ' · Running…' : ''}</span>
        </div>
        <div class="chat-row-actions">
          <button type="button" class="btn-xs ren-chat-btn">Ren</button>
          <button type="button" class="btn-xs danger del-chat-btn">Del</button>
        </div>`;
      row.addEventListener('click', (e) => {
        if (e.target.closest('.chat-row-actions')) return;
        state.activeSessionId = s.id;
        renderDrawer();
        renderChat();
        $('chatsModal').classList.add('hidden');
        switchTab('chat');
      });
      row.querySelector('.ren-chat-btn').addEventListener('click', (e) => { e.stopPropagation(); renameSessionFlow(s); });
      row.querySelector('.del-chat-btn').addEventListener('click', (e) => { e.stopPropagation(); deleteSessionFlow(s); });
      list.appendChild(row);
    });
  }

  function renderCliConvs() {
    const list = $('cliConvsList');
    if (!list) return;
    const q = ($('chatSearchInput')?.value || '').trim().toLowerCase();
    const items = state.cliConvs.filter((c) => !q || (c.title || '').toLowerCase().includes(q) || c.id.toLowerCase().includes(q));
    if (!items.length) {
      list.innerHTML = '<small class="helper-text">No CLI conversations found for this profile yet.</small>';
      return;
    }
    list.innerHTML = '';
    items.forEach((c) => {
      const already = state.sessions.some((s) => s.conversationId === c.id);
      const row = document.createElement('div');
      row.className = 'chat-row';
      row.innerHTML = `
        <div class="chat-row-main">
          <span class="chat-row-title">${escapeHtml(c.title || '(untitled)')}</span>
          <span class="chat-row-meta">${escapeHtml(c.id.slice(0, 8))} · ${escapeHtml(c.modified || c.status || '')}</span>
        </div>
        <button type="button" class="btn-xs ${already ? '' : 'accent'} import-cli-btn">${already ? 'Open' : 'Import'}</button>`;
      row.querySelector('.import-cli-btn').addEventListener('click', async () => {
        try {
          const r = await apiFetch('/api/sessions/import', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ conversationId: c.id, title: c.title, profileId: state.activeProfileId || 'default' }),
          });
          if (!state.sessions.some((x) => x.id === r.session.id)) state.sessions.unshift(r.session);
          state.activeSessionId = r.session.id;
          renderDrawer(); renderChatsModalList(); renderChat();
          $('chatsModal').classList.add('hidden');
          switchTab('chat');
          toast(r.reused ? 'Opened linked chat' : 'Imported CLI chat');
        } catch (err) { toast(err.message); }
      });
      list.appendChild(row);
    });
  }

  async function loadCliConversations() {
    const btn = $('loadCliConvsBtn');
    const list = $('cliConvsList');
    btn.disabled = true;
    btn.textContent = 'Loading…';
    list.innerHTML = '<small class="helper-text">Reading <code>agy conversations list</code>…</small>';
    try {
      const r = await apiFetch(`/api/cli/conversations?profileId=${encodeURIComponent(state.activeProfileId || 'default')}`);
      state.cliConvs = r.conversations || [];
      if (!state.cliConvs.length && r.raw) {
        list.innerHTML = `<pre class="mini-log">${escapeHtml(r.raw)}</pre>`;
      } else {
        renderCliConvs();
      }
    } catch (err) {
      list.innerHTML = `<small class="helper-text" style="color:#fca5a5;">${escapeHtml(err.message)}</small>`;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Load CLI History';
    }
  }

  const openChatsModal = () => {
    $('chatsModal').classList.remove('hidden');
    $('cliProfileLabel').textContent = getProfileLabel(state.activeProfileId || 'default');
    renderChatsModalList();
    if (state.cliConvs.length) renderCliConvs();
  };
  $('openChatsBtn')?.addEventListener('click', openChatsModal);
  $('openChatsFromDrawerBtn')?.addEventListener('click', () => { closeDrawer(); openChatsModal(); });
  $('closeChatsModalBtn')?.addEventListener('click', () => $('chatsModal').classList.add('hidden'));
  $('modalNewChatBtn')?.addEventListener('click', () => createNewSession({ closeModal: true }));
  $('quickNewChatBtn')?.addEventListener('click', () => createNewSession());
  $('newSessionBtn').addEventListener('click', () => createNewSession({ closeNav: true }));
  $('chatSearchInput')?.addEventListener('input', () => { renderChatsModalList(); if (state.cliConvs.length) renderCliConvs(); });
  $('loadCliConvsBtn')?.addEventListener('click', loadCliConversations);

  $('addSnippetBtn').addEventListener('click', () => {
    const label = prompt('Snippet title (e.g. Trim intro):');
    if (!label) return;
    const text = prompt('Prompt text:');
    if (!text) return;
    state.snippets.push({ id: 'sn_' + Date.now(), label, text });
    saveSnippets();
    renderDrawer();
    toast('Saved prompt snippet');
  });

  // --- Chat Rendering (Multi-turn + Detached Background Stream + Markdown + @ + Voice) ---
  function renderAttachments() {
    const bar = $('attachmentBar');
    if (!state.attachments.length) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
    bar.classList.remove('hidden');
    bar.innerHTML = state.attachments.map((a, i) => `<span class="att-chip">${escapeHtml(a)} <button type="button" data-idx="${i}">&times;</button></span>`).join('');
    bar.querySelectorAll('button').forEach((b) =>
      b.addEventListener('click', () => { state.attachments.splice(Number(b.dataset.idx), 1); renderAttachments(); })
    );
  }

  function renderChat() {
    const s = getActiveSession();
    if (!s) return;
    $('activeSessionTitle').textContent = s.title;
    $('modelSelect').value = s.model || 'default';
    $('modeSelect').value = s.mode === 'auto' ? 'accept-edits' : (s.mode || 'turbo');
    $('effortSelect').value = s.effort || 'medium';
    $('convBadge').classList.toggle('hidden', !s.conversationId);
    $('resetConvBtn').classList.toggle('hidden', !s.conversationId);
    updateComposerButtons();

    const box = $('chatMessages');
    box.innerHTML = '';
    const activeEntry = state.activeRuns.get(s.id);
    const displayMessages = [...(s.messages || [])];
    if (activeEntry?.liveMsg && !displayMessages.includes(activeEntry.liveMsg)) {
      displayMessages.push(activeEntry.liveMsg);
    }

    if (!displayMessages.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = `
        <h2>Ready on your cloud Linux machine</h2>
        <p>Background runs stay alive even when you switch apps or lock your phone. Tap <strong>+</strong> for a new chat or type <strong>@</strong> to attach files.</p>
        <div class="quick-chips"></div>`;
      const chips = empty.querySelector('.quick-chips');
      state.snippets.slice(0, 3).forEach((sn) => {
        const b = document.createElement('button');
        b.className = 'chip';
        b.textContent = sn.label;
        b.addEventListener('click', () => { $('chatInput').value = sn.text; $('chatForm').requestSubmit(); });
        chips.appendChild(b);
      });
      box.appendChild(empty);
      return;
    }

    const dedupeTools = (tools) => {
      const map = new Map();
      for (const t of tools || []) map.set(t.name, t);
      return Array.from(map.values());
    };

    displayMessages.forEach((m, idx) => {
      const wrap = document.createElement('div');
      wrap.className = `msg-wrap ${m.role}`;

      const el = document.createElement('div');
      el.className = `msg ${m.role} ${m.error ? 'error' : ''}`;

      const uniqueTools = dedupeTools(m.tools);
      if (uniqueTools.length) {
        const tw = document.createElement('div');
        tw.className = 'msg-tools';
        tw.innerHTML = uniqueTools.map((t) => {
          const st = String(t.state || '').toUpperCase();
          return `<span class="tool-pill ${st === 'ACTIVE' ? 'active' : 'done'}">${escapeHtml(t.name)} · ${escapeHtml(st === 'DONE' ? '✓' : st)}</span>`;
        }).join('');
        el.appendChild(tw);
      }

      if (m.role === 'assistant') {
        const md = renderMarkdown(m.text || (activeEntry?.liveMsg === m ? 'Working in background…' : ''));
        if (typeof md === 'string') el.insertAdjacentHTML('beforeend', md);
        else el.appendChild(md);

        if (activeEntry?.liveMsg === m) {
          const bgNote = document.createElement('div');
          bgNote.className = 'bg-run-banner';
          bgNote.innerHTML = `<span class="status-dot running" style="width:6px;height:6px;"></span><span>${activeEntry.reconnecting ? 'Reconnecting stream (task still running on server)…' : 'Running detached — safe to switch apps'}</span>`;
          el.appendChild(bgNote);
        }

        const denied = m.needsApproval || /cannot prompt for, so it was auto-denied|required the .* permission|--mode auto is not available/i.test(m.text || '');
        if (denied && s.mode !== 'turbo') {
          const actRow = document.createElement('div');
          actRow.className = 'msg-action-row';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn-xs accent';
          btn.textContent = 'Switch to Turbo & Retry';
          btn.addEventListener('click', async () => {
            await patchSession({ mode: 'turbo' });
            $('modeSelect').value = 'turbo';
            const prevUser = displayMessages.slice(0, idx).reverse().find((x) => x.role === 'user');
            if (prevUser) {
              $('chatInput').value = prevUser.text;
              $('chatForm').requestSubmit();
            } else {
              toast('Switched to Turbo mode');
            }
          });
          actRow.appendChild(btn);
          el.appendChild(actRow);
        }
      } else {
        const txt = document.createElement('div');
        txt.textContent = m.text;
        el.appendChild(txt);
      }

      if (m.attachments?.length) {
        const aw = document.createElement('div');
        aw.className = 'msg-atts';
        aw.innerHTML = m.attachments.map((a) => `<span class="msg-att-pill">${escapeHtml(a)}</span>`).join('');
        el.appendChild(aw);
      }

      wrap.appendChild(el);
      if (m.ts) {
        const timeEl = document.createElement('span');
        timeEl.className = 'msg-time';
        try {
          timeEl.textContent = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        } catch {}
        wrap.appendChild(timeEl);
      }
      box.appendChild(wrap);
    });
    box.scrollTop = box.scrollHeight;
  }

  async function patchSession(body) {
    const s = getActiveSession();
    if (!s) return;
    Object.assign(s, body);
    if (body.resetConversation) s.conversationId = null;
    await apiFetch(`/api/sessions/${s.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  $('modelSelect').addEventListener('change', () => patchSession({ model: $('modelSelect').value }));
  $('modeSelect').addEventListener('change', () => patchSession({ mode: $('modeSelect').value }));
  $('effortSelect').addEventListener('change', () => patchSession({ effort: $('effortSelect').value }));
  $('resetConvBtn').addEventListener('click', async () => {
    await patchSession({ resetConversation: true });
    renderChat();
    toast('Conversation context reset — next message starts fresh');
  });

  // @ File Autocomplete inside Chat composer
  let atTimer = null;
  $('chatInput').addEventListener('input', () => {
    const el = $('chatInput');
    el.style.height = 'auto';
    el.style.height = Math.min(120, el.scrollHeight) + 'px';

    const val = el.value.slice(0, el.selectionStart || el.value.length);
    const match = val.match(/(?:^|\s)@([^\s]*)$/);
    const popup = $('atPopup');
    if (!match) { popup.classList.add('hidden'); return; }

    clearTimeout(atTimer);
    atTimer = setTimeout(async () => {
      try {
        const r = await apiFetch(`/api/files/search?q=${encodeURIComponent(match[1])}`);
        if (!r.entries?.length) { popup.classList.add('hidden'); return; }
        popup.innerHTML = '';
        r.entries.slice(0, 8).forEach((entry) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'at-item';
          btn.textContent = entry.mention;
          btn.addEventListener('click', () => {
            const before = el.value.slice(0, (el.selectionStart || el.value.length) - match[1].length - 1);
            const after = el.value.slice(el.selectionStart || el.value.length);
            el.value = `${before}${entry.mention} ${after}`;
            if (!state.attachments.includes(entry.mention)) state.attachments.push(entry.mention);
            renderAttachments();
            popup.classList.add('hidden');
            el.focus();
          });
          popup.appendChild(btn);
        });
        popup.classList.remove('hidden');
      } catch { popup.classList.add('hidden'); }
    }, 120);
  });

  // Voice-to-prompt
  $('micBtn').addEventListener('click', () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return toast('Voice dictation is not supported in this WebView');
    if (state.recognizing && state.recognition) { state.recognition.stop(); return; }
    const rec = new SR();
    rec.lang = 'en-US';
    rec.interimResults = false;
    state.recognition = rec;
    state.recognizing = true;
    $('micBtn').classList.add('recording');
    rec.onresult = (ev) => {
      const text = ev.results?.[0]?.[0]?.transcript || '';
      if (text) $('chatInput').value = ($('chatInput').value ? $('chatInput').value + ' ' : '') + text;
    };
    rec.onerror = () => toast('Mic permission denied or unavailable');
    rec.onend = () => { state.recognizing = false; $('micBtn').classList.remove('recording'); };
    rec.start();
  });

  $('attachFileBtn').addEventListener('click', () => switchTab('files'));

  // Explicit Stop sends POST /stop to terminate detached agy run
  $('stopBtn').addEventListener('click', async () => {
    const s = getActiveSession();
    if (!s) return;
    const entry = state.activeRuns.get(s.id);
    if (!entry) return;
    entry.stoppedByUser = true;
    toast('Stopping task…');
    try {
      await apiFetch(`/api/chat/runs/${entry.runId}/stop`, { method: 'POST' });
    } catch {}
  });

  function scheduleRunReattach(sessionId, entry, delayMs = 1500) {
    if (entry.stoppedByUser || !state.activeRuns.has(sessionId)) return;
    clearTimeout(entry.retryTimer);
    entry.reconnecting = true;
    if (sessionId === state.activeSessionId) renderChat();
    entry.retryTimer = setTimeout(() => {
      if (state.activeRuns.get(sessionId) === entry) {
        attachRunStream(sessionId, entry.runId, entry.lastEventId);
      }
    }, delayMs);
  }

  async function attachRunStream(sessionId, runId, fromIndex = 0) {
    const entry = state.activeRuns.get(sessionId);
    if (!entry || entry.runId !== runId) return;
    if (entry.abortCtrl) {
      try { entry.abortCtrl.abort(); } catch {}
    }
    const ctrl = new AbortController();
    entry.abortCtrl = ctrl;
    entry.reconnecting = false;

    let sawDone = false;
    let renderScheduled = false;
    const scheduleRender = () => {
      if (renderScheduled || sessionId !== state.activeSessionId) return;
      renderScheduled = true;
      requestAnimationFrame(() => { renderScheduled = false; renderChat(); });
    };

    try {
      const headers = {};
      if (getToken()) headers['X-Pocket-Token'] = getToken();
      const res = await fetch(apiUrl(`/api/chat/runs/${encodeURIComponent(runId)}/stream?from=${fromIndex}`), {
        method: 'GET', headers, signal: ctrl.signal,
      });
      if (res.status === 404) {
        // Server restarted — refresh persisted sessions cleanly
        state.activeRuns.delete(sessionId);
        await loadSessions();
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split('\n\n');
        buf = frames.pop() || '';
        for (const frame of frames) {
          let eventId = null;
          let eventName = 'message';
          let dataLine = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith(':')) continue;
            if (line.startsWith('id:')) eventId = parseInt(line.slice(3).trim(), 10);
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            if (line.startsWith('data:')) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;
          if (Number.isFinite(eventId) && eventId >= entry.lastEventId) {
            entry.lastEventId = eventId + 1;
          }
          const payload = JSON.parse(dataLine);
          const sess = state.sessions.find((x) => x.id === sessionId);
          if (eventName === 'init' && payload.conversationId && sess) {
            sess.conversationId = payload.conversationId;
          } else if (eventName === 'delta') {
            entry.liveMsg.text += payload.text || '';
            scheduleRender();
          } else if (eventName === 'tool') {
            const idx = entry.liveMsg.tools.findIndex((t) => t.name === payload.name && t.state === 'ACTIVE');
            if (idx >= 0) entry.liveMsg.tools[idx] = payload;
            else entry.liveMsg.tools.push(payload);
            scheduleRender();
          } else if (eventName === 'done') {
            sawDone = true;
            clearTimeout(entry.retryTimer);
            state.activeRuns.delete(sessionId);
            if (payload.session) {
              const sIdx = state.sessions.findIndex((x) => x.id === payload.session.id);
              if (sIdx >= 0) state.sessions[sIdx] = { ...payload.session, running: false, activeRunId: null };
            }
            renderDrawer();
            renderChatsModalList();
            updateComposerButtons();
            if (sessionId === state.activeSessionId) renderChat();
            if (!payload.message?.cancelled) {
              notifyUser('Pocket AGY finished', (payload.message?.text || '').slice(0, 100));
            }
            return;
          }
        }
      }
      // Stream closed cleanly by proxy/OS before `done` — NEVER treat as fatal; auto-reattach!
      if (!sawDone && state.activeRuns.get(sessionId) === entry) {
        scheduleRunReattach(sessionId, entry, 1200);
      }
    } catch (err) {
      if (ctrl.signal.aborted && entry.abortCtrl !== ctrl) return; // superseded by newer stream
      if (!sawDone && state.activeRuns.get(sessionId) === entry) {
        scheduleRunReattach(sessionId, entry, 2000);
      }
    }
  }

  function reattachRunningSessions() {
    state.sessions.forEach((s) => {
      if (s.running && s.activeRunId && !state.activeRuns.has(s.id)) {
        const entry = {
          runId: s.activeRunId,
          lastEventId: 0,
          abortCtrl: null,
          liveMsg: { role: 'assistant', text: '', tools: [] },
          reconnecting: false,
          retryTimer: null,
          stoppedByUser: false,
        };
        state.activeRuns.set(s.id, entry);
        attachRunStream(s.id, s.activeRunId, 0);
      } else if (s.running && s.activeRunId && state.activeRuns.has(s.id)) {
        const entry = state.activeRuns.get(s.id);
        if (entry.reconnecting) {
          clearTimeout(entry.retryTimer);
          attachRunStream(s.id, entry.runId, entry.lastEventId);
        }
      }
    });
    updateComposerButtons();
  }

  $('chatForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('chatInput');
    const text = input.value.trim();
    const s = getActiveSession();
    if (!text || !s) return;
    if (state.activeRuns.has(s.id)) {
      toast('Wait for this chat to finish, tap Stop, or tap + for a new chat');
      return;
    }

    $('atPopup').classList.add('hidden');
    const attachments = [...state.attachments];
    state.attachments = [];
    renderAttachments();
    input.value = '';
    input.style.height = 'auto';

    s.messages.push({ role: 'user', text, attachments, ts: new Date().toISOString() });
    const liveMsg = { role: 'assistant', text: '', tools: [] };
    const entry = {
      runId: null,
      lastEventId: 0,
      abortCtrl: null,
      liveMsg,
      reconnecting: false,
      retryTimer: null,
      stoppedByUser: false,
    };

    try {
      const r = await apiFetch('/api/chat/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: s.id,
          message: text,
          attachments,
          profileId: state.activeProfileId || 'default',
        }),
      });
      entry.runId = r.run.id;
      s.running = true;
      s.activeRunId = r.run.id;
      s.profileId = state.activeProfileId || s.profileId || 'default';
      state.activeRuns.set(s.id, entry);
      renderDrawer();
      renderChatsModalList();
      renderChat();
      attachRunStream(s.id, entry.runId, 0);
    } catch (err) {
      if (err.status === 409 && err.data?.activeRun?.id) {
        entry.runId = err.data.activeRun.id;
        state.activeRuns.set(s.id, entry);
        attachRunStream(s.id, entry.runId, 0);
        toast('Reattached to running task');
      } else {
        s.messages.push({ role: 'assistant', text: `Error: ${err.message}`, error: true, ts: new Date().toISOString() });
        renderChat();
      }
    }
  });

  // --- Hub Tab ---
  async function refreshHubStatus() {
    try {
      const r = await apiFetch('/api/hub/status');
      const hub = r.hub || {};
      state.hubUrl = hub.url || '';
      $('hubBadge').textContent = hub.running ? `Running :${hub.port}` : 'Stopped';
      if (hub.url && !$('hubUrlInput').value) { $('hubUrlInput').value = hub.url; $('hubOpenExtBtn').href = hub.url; }
      if (r.sshTunnelCmd) {
        $('hubCmdBox').classList.remove('hidden');
        $('hubCmdBox').textContent = `SSH tunnel:\n${r.sshTunnelCmd}\n\nHub URL:\n${hub.url || 'http://localhost:4400'}`;
      }
    } catch {}
  }
  $('hubStartTopBtn').addEventListener('click', async () => {
    try {
      const r = await apiFetch('/api/hub/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      state.hubUrl = r.hub.url;
      $('hubUrlInput').value = r.hub.url;
      $('hubOpenExtBtn').href = r.hub.url;
      $('hubBadge').textContent = `Running :${r.hub.port}`;
      $('hubCmdBox').classList.remove('hidden');
      $('hubCmdBox').textContent = `Hub URL:\n${r.hub.url}\n\nSSH tunnel:\n${r.sshTunnelCmd}`;
      toast('agy --hub started in tmux');
    } catch (err) { toast(err.message); }
  });
  $('hubStopTopBtn').addEventListener('click', async () => {
    await apiFetch('/api/hub/stop', { method: 'POST' });
    $('hubBadge').textContent = 'Stopped';
    $('hubFrame').classList.add('hidden');
    $('hubHint').classList.remove('hidden');
    toast('Stopped agy --hub');
  });
  $('hubCopyUrlBtn').addEventListener('click', async () => {
    const url = $('hubUrlInput').value.trim() || state.hubUrl;
    if (!url) return toast('Start Hub first');
    await navigator.clipboard?.writeText(url).catch(() => {});
    toast('Copied Hub URL');
  });
  $('hubLoadBtn').addEventListener('click', () => {
    const url = $('hubUrlInput').value.trim();
    if (!url) return toast('Paste a reachable Hub URL first');
    $('hubOpenExtBtn').href = url;
    $('hubFrame').src = url;
    $('hubFrame').classList.remove('hidden');
    $('hubHint').classList.add('hidden');
  });

  // --- Files, Editor, Batch Delete & Async ffmpeg Jobs ---
  const isTextFile = (name) => /\.(txt|md|json|js|ts|mjs|cjs|py|sh|css|html|xml|yml|yaml|toml|ini|env|log|csv|sql|java|kt|gradle|properties)$/i.test(name);
  const isVideoFile = (name) => /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(name);
  const isImgFile = (name) => /\.(png|jpe?g|gif|webp)$/i.test(name);

  function updateBatchBtn() {
    const n = state.selectedPaths.size;
    $('batchDelBtn').textContent = `Delete (${n})`;
    $('batchDelBtn').classList.toggle('hidden', !state.selectMode || n === 0);
    $('toggleSelectBtn').textContent = state.selectMode ? 'Done' : 'Select';
  }

  $('toggleSelectBtn').addEventListener('click', () => {
    state.selectMode = !state.selectMode;
    if (!state.selectMode) state.selectedPaths.clear();
    updateBatchBtn();
    loadFiles(state.currentPath);
  });

  $('batchDelBtn').addEventListener('click', async () => {
    const paths = Array.from(state.selectedPaths);
    if (!paths.length || !confirm(`Delete ${paths.length} selected item(s)?`)) return;
    await apiFetch('/api/files/batch-delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    state.selectedPaths.clear();
    state.selectMode = false;
    updateBatchBtn();
    toast(`Deleted ${paths.length} item(s)`);
    loadFiles(state.currentPath);
    refreshStatus();
  });

  $('newFolderBtn').addEventListener('click', async () => {
    const name = prompt('New folder name:');
    if (!name) return;
    await apiFetch('/api/files/mkdir', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parent: state.currentPath, name }),
    });
    toast(`Created folder ${name}`);
    loadFiles(state.currentPath);
  });

  async function openEditor(relPath, name) {
    try {
      const r = await apiFetch(`/api/files/content?path=${encodeURIComponent(relPath)}`);
      state.editingPath = relPath;
      $('editorTitle').textContent = name;
      $('editorTextarea').value = r.content;
      $('editorModal').classList.remove('hidden');
    } catch (err) {
      toast(err.message);
    }
  }
  const closeEditor = () => { $('editorModal').classList.add('hidden'); state.editingPath = null; };
  $('closeEditorBtn').addEventListener('click', closeEditor);
  $('editorCancelBtn').addEventListener('click', closeEditor);
  $('editorSaveBtn').addEventListener('click', async () => {
    if (!state.editingPath) return;
    try {
      await apiFetch('/api/files/content', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: state.editingPath, content: $('editorTextarea').value }),
      });
      toast('Saved file');
      closeEditor();
      loadFiles(state.currentPath);
    } catch (err) { toast(err.message); }
  });

  // Video Trim Modal
  $('closeTrimBtn').addEventListener('click', () => $('trimModal').classList.add('hidden'));
  $('trimForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.trimTargetPath) return;
    $('trimModal').classList.add('hidden');
    await queueFfmpegJob(state.trimTargetPath, 'trim', {
      start: $('trimStartInput').value.trim(),
      end: $('trimEndInput').value.trim(),
      fastCopy: $('trimFastCopy').checked,
    });
  });

  async function queueFfmpegJob(relPath, action, options = {}) {
    try {
      await apiFetch('/api/jobs/ffmpeg', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: relPath, action, options }),
      });
      toast(`Started job: ${action}`);
      startJobPolling();
    } catch (err) {
      toast(err.message);
    }
  }

  function renderJobs() {
    const activeCount = state.jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
    $('jobsBadge').textContent = String(activeCount);
    $('jobsBadge').classList.toggle('hidden', activeCount === 0);

    const drawer = $('jobsDrawer');
    const visible = state.jobs.slice(0, 6);
    if (!visible.length) { drawer.classList.add('hidden'); return; }
    drawer.classList.remove('hidden');
    drawer.innerHTML = '';

    visible.forEach((j) => {
      const div = document.createElement('div');
      div.className = 'job-item';
      const canAttach = j.status === 'done' && j.mentions?.length;
      div.innerHTML = `
        <div class="job-row">
          <span class="mono"><strong>${escapeHtml(j.action)}</strong> · ${escapeHtml(j.stage)}</span>
          <div style="display:flex;gap:4px;align-items:center;">
            <span class="mono">${j.progress}%</span>
            ${(j.status === 'running' || j.status === 'queued') ? '<button class="btn-xs danger cancel-job">Stop</button>' : ''}
            ${canAttach ? '<button class="btn-xs accent attach-job">@Chat</button>' : ''}
          </div>
        </div>
        <div class="progress-track"><div class="progress-fill ${j.status === 'error' ? 'critical' : ''}" style="width:${j.progress}%"></div></div>
        ${j.error ? `<small style="color:#fca5a5;">${escapeHtml(j.error)}</small>` : ''}`;

      div.querySelector('.cancel-job')?.addEventListener('click', async () => {
        await apiFetch(`/api/jobs/${j.id}/cancel`, { method: 'POST' });
        pollJobs();
      });
      div.querySelector('.attach-job')?.addEventListener('click', () => {
        j.mentions.forEach((m) => { if (!state.attachments.includes(m)) state.attachments.push(m); });
        renderAttachments();
        switchTab('chat');
        toast(`Attached ${j.mentions.length} output(s)`);
      });
      drawer.appendChild(div);
    });
  }

  let prevRunningIds = new Set();
  async function pollJobs() {
    try {
      const r = await apiFetch('/api/jobs');
      const jobs = r.jobs || [];
      for (const j of jobs) {
        if (prevRunningIds.has(j.id) && (j.status === 'done' || j.status === 'error')) {
          notifyUser(`Video job ${j.status}: ${j.action}`, j.outputPath || j.error || '');
          loadFiles(state.currentPath);
          refreshStatus();
        }
      }
      prevRunningIds = new Set(jobs.filter((j) => j.status === 'running' || j.status === 'queued').map((j) => j.id));
      state.jobs = jobs;
      renderJobs();
      if (prevRunningIds.size === 0 && state.jobsTimer) {
        clearInterval(state.jobsTimer);
        state.jobsTimer = null;
      }
    } catch {}
  }

  function startJobPolling() {
    pollJobs();
    if (!state.jobsTimer) state.jobsTimer = setInterval(pollJobs, 900);
  }

  async function loadFiles(relPath = 'uploads') {
    state.currentPath = relPath;
    const parts = relPath.split('/').filter(Boolean);
    const bc = $('fileBreadcrumbs');
    bc.innerHTML = `<button data-p="">workspace</button> / ` + parts
      .map((p, i) => `<button data-p="${escapeHtml(parts.slice(0, i + 1).join('/'))}">${escapeHtml(p)}</button> / `)
      .join('');
    bc.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => loadFiles(b.dataset.p)));

    const list = $('filesList');
    try {
      const data = await apiFetch(`/api/files?path=${encodeURIComponent(relPath)}`);
      if (!data.entries.length) {
        list.innerHTML = `<div class="empty-state"><p>Empty folder <code>${escapeHtml(relPath || 'workspace')}</code>. Tap <strong>+ Upload</strong> to add videos or files.</p></div>`;
        return;
      }
      list.innerHTML = '';
      data.entries.forEach((entry) => {
        const row = document.createElement('div');
        row.className = 'file-row';
        const isVid = isVideoFile(entry.name);
        const isImg = isImgFile(entry.name);
        const isTxt = isTextFile(entry.name);
        const tk = getToken() ? `&t=${encodeURIComponent(getToken())}` : '';
        const dlUrl = apiUrl(`/api/files/download?path=${encodeURIComponent(entry.path)}${tk}`);
        const checked = state.selectedPaths.has(entry.path) ? 'checked' : '';

        row.innerHTML = `
          <div class="file-row-left">
            ${state.selectMode ? `<input type="checkbox" class="sel-box" ${checked} />` : ''}
            <div class="file-info">
              <span class="file-name">${entry.isDir ? '📁 ' : ''}${escapeHtml(entry.name)}</span>
              <span class="file-meta">${entry.isDir ? 'Folder' : 'File'} · ${fmtBytes(entry.size)}</span>
            </div>
          </div>
          <div class="file-btns">
            ${!entry.isDir ? `<button class="btn-xs accent dl-btn">Download</button>` : ''}
            ${!entry.isDir ? `<button class="btn-xs attach-btn">@Chat</button>` : ''}
            ${!entry.isDir && isTxt ? `<button class="btn-xs edit-btn">Edit</button>` : ''}
            ${isVid ? `
              <button class="btn-xs accent ff-ai">AI Prep</button>
              <button class="btn-xs ff-720">720p</button>
              <button class="btn-xs ff-916">9:16</button>
              <button class="btn-xs ff-trim">Trim</button>
              <button class="btn-xs ff-mp3">MP3</button>
              <button class="btn-xs ff-thumb">Thumb</button>
              <button class="btn-xs ff-mute">Mute</button>
              <button class="btn-xs ff-frames">Frames</button>
              <button class="btn-xs ff-probe">Info</button>
            ` : ''}
            <button class="btn-xs ren-btn">Ren</button>
            <button class="btn-xs danger del-btn">Del</button>
          </div>`;

        const triggerDownload = () => {
          const mime = isVid ? 'video/mp4' : isImg ? 'image/jpeg' : 'application/octet-stream';
          if (window.PocketNative?.downloadToDevice) {
            window.PocketNative.downloadToDevice(apiUrl(`/api/files/download?path=${encodeURIComponent(entry.path)}`), entry.name, mime, getToken());
            toast(`Downloading ${entry.name} to Downloads...`);
            return;
          }
          const a = document.createElement('a');
          a.href = dlUrl;
          a.download = entry.name;
          a.click();
          toast(`Downloading ${entry.name}`);
        };

        row.querySelector('.sel-box')?.addEventListener('change', (e) => {
          if (e.target.checked) state.selectedPaths.add(entry.path);
          else state.selectedPaths.delete(entry.path);
          updateBatchBtn();
        });

        row.querySelector('.file-name').addEventListener('click', () => {
          if (entry.isDir) return loadFiles(entry.path);
          if (isVid || isImg) {
            $('previewTitle').textContent = entry.name;
            $('previewDownloadBtn').onclick = triggerDownload;
            $('previewBody').innerHTML = isVid
              ? `<video controls playsinline src="${dlUrl}&inline=1"></video>`
              : `<img src="${dlUrl}&inline=1" alt="${escapeHtml(entry.name)}" />`;
            $('filePreviewPanel').classList.remove('hidden');
          } else if (isTxt) {
            openEditor(entry.path, entry.name);
          }
        });

        row.querySelector('.edit-btn')?.addEventListener('click', () => openEditor(entry.path, entry.name));
        row.querySelector('.attach-btn')?.addEventListener('click', () => {
          const mention = `@${entry.path}`;
          if (!state.attachments.includes(mention)) state.attachments.push(mention);
          renderAttachments();
          switchTab('chat');
          toast(`Attached ${mention}`);
        });
        row.querySelector('.ff-ai')?.addEventListener('click', () => queueFfmpegJob(entry.path, 'ai-bundle'));
        row.querySelector('.ff-720')?.addEventListener('click', () => queueFfmpegJob(entry.path, 'compress-720p'));
        row.querySelector('.ff-916')?.addEventListener('click', () => queueFfmpegJob(entry.path, 'reels-9x16'));
        row.querySelector('.ff-mp3')?.addEventListener('click', () => queueFfmpegJob(entry.path, 'extract-audio'));
        row.querySelector('.ff-thumb')?.addEventListener('click', () => queueFfmpegJob(entry.path, 'thumbnail'));
        row.querySelector('.ff-mute')?.addEventListener('click', () => queueFfmpegJob(entry.path, 'mute'));
        row.querySelector('.ff-frames')?.addEventListener('click', () => queueFfmpegJob(entry.path, 'extract-frames'));
        row.querySelector('.ff-probe')?.addEventListener('click', () => queueFfmpegJob(entry.path, 'probe'));
        row.querySelector('.ff-trim')?.addEventListener('click', () => {
          state.trimTargetPath = entry.path;
          $('trimTitle').textContent = `Trim ${entry.name}`;
          $('trimModal').classList.remove('hidden');
        });

        row.querySelector('.ren-btn').addEventListener('click', async () => {
          const toName = prompt('Rename to:', entry.name);
          if (!toName || toName === entry.name) return;
          await apiFetch('/api/files/rename', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: entry.path, toName }),
          });
          toast('Renamed');
          loadFiles(state.currentPath);
        });

        row.querySelector('.dl-btn')?.addEventListener('click', triggerDownload);

        row.querySelector('.del-btn').addEventListener('click', async () => {
          if (!confirm(`Delete "${entry.name}"?`)) return;
          await apiFetch(`/api/files?path=${encodeURIComponent(entry.path)}`, { method: 'DELETE' });
          toast('Deleted');
          loadFiles(state.currentPath);
          refreshStatus();
        });
        list.appendChild(row);
      });
    } catch (err) {
      list.innerHTML = `<div class="empty-state"><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  $('closePreviewBtn').addEventListener('click', () => { $('filePreviewPanel').classList.add('hidden'); $('previewBody').innerHTML = ''; });
  $('refreshFilesBtn').addEventListener('click', () => { loadFiles(state.currentPath); pollJobs(); });

  // --- Chunked / Resumable Upload (2 MB chunks + automatic retry on network drops) ---
  const CHUNK_SIZE = 2 * 1024 * 1024;
  $('fileInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    for (const f of files) await uploadFileChunked(f, state.currentPath || 'uploads');
    e.target.value = '';
    loadFiles(state.currentPath);
    refreshStatus();
  });

  $('cancelUploadBtn').addEventListener('click', () => {
    state.uploadAbort?.abort();
  });

  async function uploadFileChunked(file, targetDir) {
    const card = $('uploadProgressCard');
    card.classList.remove('hidden');
    $('uploadFileName').textContent = `Preparing ${file.name}...`;
    $('uploadPercent').textContent = '0%';
    $('uploadProgressFill').style.width = '0%';
    $('uploadSubtext').textContent = `${fmtBytes(file.size)} · chunked resumable`;

    const ctrl = new AbortController();
    state.uploadAbort = ctrl;
    const headersJson = { 'Content-Type': 'application/json' };
    if (getToken()) headersJson['X-Pocket-Token'] = getToken();
    const startTs = Date.now();
    let uploadId = null;

    try {
      const init = await apiFetch('/api/uploads/init', {
        method: 'POST', headers: headersJson,
        body: JSON.stringify({ filename: file.name, dir: targetDir, totalSize: file.size }),
      });
      uploadId = init.id;
      let offset = 0;

      while (offset < file.size || (file.size === 0 && offset === 0)) {
        if (ctrl.signal.aborted) throw new Error('Upload cancelled');
        const end = Math.min(file.size, offset + CHUNK_SIZE);
        const blob = file.slice(offset, end);
        let attempt = 0;
        let sent = false;

        while (!sent && attempt < 4) {
          try {
            attempt++;
            const chunkHeaders = { 'Content-Type': 'application/octet-stream' };
            if (getToken()) chunkHeaders['X-Pocket-Token'] = getToken();
            const res = await fetch(apiUrl(`/api/uploads/${uploadId}/chunk?offset=${offset}`), {
              method: 'POST', headers: chunkHeaders, body: blob, signal: ctrl.signal,
            });
            const data = await res.json();
            if (res.status === 409 && typeof data.expectedOffset === 'number') {
              offset = data.expectedOffset;
              break;
            }
            if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
            offset = data.received;
            sent = true;
          } catch (chunkErr) {
            if (ctrl.signal.aborted) throw chunkErr;
            if (attempt >= 4) throw chunkErr;
            $('uploadSubtext').textContent = `Retrying chunk (${attempt}/4)...`;
            await new Promise((r) => setTimeout(r, 800 * attempt));
          }
        }

        const pct = file.size > 0 ? Math.min(100, Math.round((offset / file.size) * 100)) : 100;
        const secs = Math.max(0.2, (Date.now() - startTs) / 1000);
        $('uploadFileName').textContent = `Uploading ${file.name}`;
        $('uploadPercent').textContent = `${pct}%`;
        $('uploadProgressFill').style.width = `${pct}%`;
        $('uploadSubtext').textContent = `${fmtBytes(offset)} / ${fmtBytes(file.size)} (${fmtBytes(offset / secs)}/s)`;
        if (file.size === 0) break;
      }

      const done = await apiFetch(`/api/uploads/${uploadId}/complete`, { method: 'POST' });
      toast(`Uploaded ${done.file.name}`);
      notifyUser('Upload complete', done.file.path);
    } catch (err) {
      if (uploadId && err.message === 'Upload cancelled') {
        apiFetch(`/api/uploads/${uploadId}`, { method: 'DELETE' }).catch(() => {});
      }
      toast(err.message);
    } finally {
      state.uploadAbort = null;
      card.classList.add('hidden');
    }
  }

  // Native Android Share-Sheet hook
  window.__onPocketSharedFile = (info) => {
    toast(info?.ok ? `Shared upload complete: ${info.name}` : `Shared upload: ${info?.message || 'started'}`);
    if (info?.ok) { switchTab('files'); loadFiles('uploads'); refreshStatus(); }
  };

  // --- Terminal (Real xterm.js + FitAddon + Python PTY) ---
  function ensureXterm() {
    if (state.term || !window.Terminal) return;
    const term = new window.Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 12.5,
      theme: {
        background: '#0a0c0f',
        foreground: '#e7ebf2',
        cursor: '#2f7df6',
        selectionBackground: 'rgba(47,125,246,0.35)',
      },
      convertEol: false,
      scrollback: 3000,
    });
    const fit = window.FitAddon ? new window.FitAddon.FitAddon() : null;
    if (fit) term.loadAddon(fit);
    term.open($('xtermHost'));
    state.term = term;
    state.fitAddon = fit;
    term.onData((data) => sendTermInput(data));
    window.addEventListener('resize', () => { if ($('tab-terminal').classList.contains('active')) fitXterm(); });
  }

  function fitXterm() {
    if (!state.term || !state.fitAddon) return;
    try {
      state.fitAddon.fit();
      if (state.termWs && state.termWs.readyState === 1) {
        state.termWs.send(JSON.stringify({ type: 'resize', cols: state.term.cols, rows: state.term.rows }));
      }
    } catch {}
  }

  let termReconnectTimer = null;
  function showSavedOauthIfAny() {
    const saved = sessionStorage.getItem('pocket_oauth_url');
    if (saved) {
      $('oauthLink').href = saved;
      $('oauthBanner').classList.remove('hidden');
    }
  }

  function connectTerminal(onReady) {
    ensureXterm();
    if (state.termWs) {
      if (state.termWs.readyState === 1 && typeof onReady === 'function') return onReady();
      try { state.termWs.close(); } catch {}
    }
    fitXterm();
    const qs = new URLSearchParams();
    if (getToken()) qs.set('t', getToken());
    qs.set('profile', state.activeProfileId || 'default');
    if (state.term) {
      qs.set('cols', String(state.term.cols || 80));
      qs.set('rows', String(state.term.rows || 24));
    }

    const ws = new WebSocket(`${wsBase()}/ws/terminal?${qs.toString()}`);
    state.termWs = ws;
    state.termRawTail = '';
    $('termStatus').textContent = 'Connecting...';
    showSavedOauthIfAny();

    ws.onopen = () => {
      $('termStatus').textContent = 'Connected (persistent)';
      fitXterm();
      if (typeof onReady === 'function') setTimeout(onReady, 250);
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'data') {
        if (state.term) state.term.write(msg.data);
        const plain = String(msg.data).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\r|\n/g, '');
        state.termRawTail = (state.termRawTail + plain).slice(-3500);
        const urlMatch = state.termRawTail.match(/https:\/\/accounts\.google\.com\/[^\s'"\])]+/);
        if (urlMatch) {
          sessionStorage.setItem('pocket_oauth_url', urlMatch[0]);
          $('oauthLink').href = urlMatch[0];
          $('oauthBanner').classList.remove('hidden');
        }
        if (/Signed in as /i.test(state.termRawTail)) {
          sessionStorage.removeItem('pocket_oauth_url');
          $('oauthBanner').classList.add('hidden');
          loadProfiles();
        }
      }
      if (msg.type === 'exit') $('termStatus').textContent = `Exited (${msg.code})`;
    };
    ws.onclose = () => {
      if (state.termWs === ws) state.termWs = null;
      $('termStatus').textContent = 'Reconnecting...';
      // Auto-reattach to persistent tmux session when app comes back online
      clearTimeout(termReconnectTimer);
      if (!document.hidden && $('tab-terminal').classList.contains('active')) {
        termReconnectTimer = setTimeout(() => {
          if (!state.termWs && $('tab-terminal').classList.contains('active')) connectTerminal();
        }, 1800);
      } else {
        $('termStatus').textContent = 'Detached (session alive)';
      }
    };
  }

  // Instantly reattach to persistent tmux session & detached chat runs when returning from Chrome/background!
  const resumeTerminalIfNeeded = () => {
    if (!csBusy) refreshCodespaceState(true);
    refreshStatus();
    state.activeRuns.forEach((entry, sessionId) => {
      if (entry.reconnecting && !entry.stoppedByUser) {
        clearTimeout(entry.retryTimer);
        attachRunStream(sessionId, entry.runId, entry.lastEventId);
      }
    });
    if ($('tab-terminal').classList.contains('active') && (!state.termWs || state.termWs.readyState > 1)) {
      setTimeout(() => connectTerminal(), 250);
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') resumeTerminalIfNeeded();
  });
  window.addEventListener('online', resumeTerminalIfNeeded);

  const sendTermInput = (data) => {
    if (!state.termWs || state.termWs.readyState !== 1) {
      connectTerminal(() => {
        if (state.termWs && state.termWs.readyState === 1) {
          state.termWs.send(JSON.stringify({ type: 'input', data }));
        }
      });
      return;
    }
    state.termWs.send(JSON.stringify({ type: 'input', data }));
  };

  $('oauthCodeForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = $('oauthCodeInput').value.trim();
    if (!code) return toast('Paste the Google authorization code first');
    sendTermInput(code + '\r');
    $('oauthCodeInput').value = '';
    sessionStorage.removeItem('pocket_oauth_url');
    $('oauthBanner').classList.add('hidden');
    toast('Sent code to agy login');
  });

  $('termClearBtn').addEventListener('click', () => {
    state.term?.clear();
    state.termRawTail = '';
    sessionStorage.removeItem('pocket_oauth_url');
    $('oauthBanner').classList.add('hidden');
  });
  $('termReconnectBtn').addEventListener('click', () => connectTerminal());
  $('termResetBtn')?.addEventListener('click', async () => {
    if (!confirm('Close current shell (including any running login) and start a fresh one?')) return;
    await apiFetch('/api/term/reset', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: state.activeProfileId || 'default' }),
    });
    sessionStorage.removeItem('pocket_oauth_url');
    $('oauthBanner').classList.add('hidden');
    state.term?.clear();
    connectTerminal();
    toast('Started fresh shell');
  });
  $('termLoginBtn').addEventListener('click', () => {
    sendTermInput('agy login\r');
  });
  document.querySelectorAll('.key-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      const raw = btn.dataset.key.replace(/\\t/g, '\t').replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\x03/g, '\x03').replace(/\\x04/g, '\x04').replace(/\\x1b/g, '\x1b');
      sendTermInput(raw);
      state.term?.focus();
    })
  );

  // --- Setup, QR Pairing, Token Rotation & Alerts ---
  async function runProvision(opts) {
    const log = $('provisionLog');
    log.classList.remove('hidden');
    log.textContent = 'Running provisioner...\n';
    try {
      const r = await apiFetch('/api/provision', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ installFfmpeg: true, ...opts }),
      });
      log.textContent = r.log || 'Done.';
      refreshStatus();
    } catch (err) { log.textContent = `Error: ${err.message}`; }
  }
  $('provisionBtn').addEventListener('click', () => runProvision({ updateAgy: false }));
  $('updateAgyBtn').addEventListener('click', () => runProvision({ updateAgy: true }));
  $('installWhisperBtn').addEventListener('click', () => runProvision({ installWhisper: true }));

  $('cleanAllUploadsBtn').addEventListener('click', async () => {
    if (!confirm('Delete ALL files inside uploads/?')) return;
    await apiFetch('/api/files/cleanup-uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    toast('uploads/ cleared');
    refreshStatus(); loadDiskBreakdown();
  });
  $('cleanOldUploadsBtn').addEventListener('click', async () => {
    const r = await apiFetch('/api/files/cleanup-uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ olderThanDays: 7 }) });
    toast(`Removed ${r.removed || 0} old item(s)`);
    refreshStatus(); loadDiskBreakdown();
  });

  $('showQrBtn').addEventListener('click', async () => {
    try {
      const base = getServerBase() || location.origin;
      const r = await apiFetch(`/api/pairing/qr?baseUrl=${encodeURIComponent(base)}`);
      $('qrImg').src = r.dataUrl;
      $('qrUrlText').textContent = r.pairUrl;
      $('qrBox').classList.remove('hidden');
    } catch (err) { toast(err.message); }
  });

  $('rotateTokenBtn').addEventListener('click', async () => {
    if (!confirm('Rotate access token? Other devices will need the new QR/link.')) return;
    try {
      const base = getServerBase() || location.origin;
      const r = await apiFetch('/api/auth/rotate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: base }),
      });
      localStorage.setItem('pocket_token', r.token);
      try { window.PocketNative?.saveConfig?.(getServerBase(), r.token); } catch {}
      toast('Token rotated & updated on this device');
      $('showQrBtn').click();
    } catch (err) { toast(err.message); }
  });

  $('enableNotifBtn').addEventListener('click', async () => {
    if (!('Notification' in window)) return toast('Use Android system notification settings for APK alerts');
    const p = await Notification.requestPermission();
    toast(`Notification permission: ${p}`);
  });

  if (localStorage.getItem('pocket_snap_dismissed') === '1') $('snapshotCard')?.classList.add('hidden');
  $('dismissSnapBtn')?.addEventListener('click', () => {
    localStorage.setItem('pocket_snap_dismissed', '1');
    $('snapshotCard')?.classList.add('hidden');
  });

  // Register PWA service worker on web only (never inside Capacitor local WebView)
  if ('serviceWorker' in navigator && location.protocol.startsWith('http') && location.hostname !== 'localhost') {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // Expose server creds to Android native bridge when available (for Share Sheet uploader)
  window.__getPocketConfig = () => ({ baseUrl: getServerBase(), token: getToken() });
  try { window.PocketNative?.saveConfig?.(getServerBase(), getToken()); } catch {}

  // Init
  renderCsBar();
  (async () => {
    const cs = await refreshCodespaceState(true);
    if (cs && cs.state === 'Shutdown' && csCfg.getAutoStart() && sessionStorage.getItem('cs_user_stopped') !== '1') {
      await startSelectedCodespace({ auto: true });
      return;
    }
    await refreshStatus();
    await loadProfiles();
    await loadSessions();
    pollJobs();
  })();
})();
