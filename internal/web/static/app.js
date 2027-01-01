'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const appPath = (() => {
    const el = document.querySelector('meta[name="rex-base"]');
    const raw = ((el && el.getAttribute('content')) || '').trim();
    const base = !raw || raw === '/' ? '' : ('/' + raw.replace(/^\/+/, '')).replace(/\/+$/, '');
    return (sub = '') => {
      if (!sub || sub === '/') return base + '/';
      if (sub.startsWith('?')) return base + '/' + sub;
      return base + '/' + sub.replace(/^\/+/, '');
    };
  })();

  const state = {
    ws: null,
    reconnectTimer: null,
    clientId: null,
    label: '',
    host: 'local',
    hosts: [{ label: 'local', display_name: 'local', local: true, online: true, sessions: [] }],
    collapsedHosts: new Set(),
    pendingSelectSessionId: null,
    pendingNewSession: null,
    newSessionTargetHost: null,
    connected: false,
    notifyEnabled: false,
    rpcSeq: 0,
    pending: new Map(),

    sessions: [],
    views: new Map(),
    activeSessionId: null,
    activeWindowId: null,
    focusedBlockId: null,
    zoomedBlockId: null,

    blockStatus: new Map(),
    blockStatusRecords: new Map(),
    ackedStatus: new Map(),
    blockPorts: new Map(),
    blockTitles: new Map(),

    panes: new Map(),
    lastLayoutKey: null,

    blockCreators: [],
    flavorMeta: new Map(),
    keymapBindings: [],
    paletteMode: 'blocks',
    paletteSelectedIdx: 0,
    paletteBackendOpen: false,
    activePrompt: null,
    pendingUploadTarget: null,
    pendingDownloadTarget: null,
  };

  const TERMINAL_FLAVOR = 'com.superlogical.terminal.shell';
  const BACKEND_FLAVOR_PREFIXES = [
    'com.superlogical.fs.',
    'com.superlogical.tunnel.',
    'com.superlogical.onboarding.',
  ];

  function isBackendFlavor(flavor) {
    if (!flavor) return false;
    return BACKEND_FLAVOR_PREFIXES.some(p => flavor.startsWith(p));
  }
  const PROMPT_ICONS = {
    document: '📄',
    folder: '📁',
    branch: '🌿',
    terminal: '⌨',
    code: '⟨/⟩',
    server: '🖥',
    database: '🗄',
    package: '📦',
    globe: '🌐',
    link: '🔗',
    person: '👤',
    tag: '🏷',
    clock: '🕒',
    star: '★',
    gear: '⚙',
    plus: '＋',
  };

  function extractMethodNames(list) {
    const set = new Set();
    if (!Array.isArray(list)) return set;
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) set.add(item.trim());
      else if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) {
        set.add(item.name.trim());
      }
    }
    return set;
  }

  function shortFlavorName(flavor) {
    if (!flavor) return '';
    const parts = flavor.split('.');
    if (parts.length <= 2) return flavor;
    const last = parts[parts.length - 1];
    const prev = parts[parts.length - 2];
    return last === prev ? last : `${prev}.${last}`;
  }

  function flavorSupportsMethod(flavor, method) {
    if (!flavor || flavor === TERMINAL_FLAVOR) return true;
    const meta = state.flavorMeta.get(flavor);
    if (!meta || meta.methods.size === 0) return false;
    return meta.methods.has(method);
  }

  async function refreshBlockCreators() {
    try {
      const res = await rpc('block_creator.list', {});
      const creators = (res && (res.creators || res.block_creators)) || [];
      state.blockCreators = Array.isArray(creators) ? creators : [];
      const map = new Map();
      for (const c of state.blockCreators) {
        if (!c || typeof c !== 'object') continue;
        const creatorId = c.id || c.creator_id || c.name || '';
        const creatorMethods = extractMethodNames(c.methods);
        const flavors = Array.isArray(c.flavors) ? c.flavors : [];
        for (const f of flavors) {
          const flavorId = typeof f === 'string' ? f : (f && (f.id || f.flavor || f.name));
          if (!flavorId) continue;
          const methods = new Set(creatorMethods);
          if (f && typeof f === 'object') {
            for (const m of extractMethodNames(f.methods)) methods.add(m);
          }
          map.set(flavorId, {
            flavor: flavorId,
            creatorId,
            title: (f && typeof f === 'object' && (f.title || f.display_name || f.name)) || shortFlavorName(flavorId),
            description: (f && typeof f === 'object' && f.description) || c.description || '',
            methods,
            raw: f,
            creator: c,
          });
        }
      }
      state.flavorMeta = map;
      if ($('palette-dialog') && $('palette-dialog').open) renderPaletteList();
    } catch {}
  }

  async function refreshKeymap() {
    try {
      const res = await rpc('client.keymap', {});
      const raw = (res && (res.bindings || res.keymap || res.actions)) || [];
      state.keymapBindings = Array.isArray(raw) ? raw : [];
      if ($('palette-dialog') && $('palette-dialog').open) renderPaletteList();
    } catch {}
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function createGhosttyCore() {
    const { GhosttyCore } = window.RexWterm;
    return GhosttyCore.load({ wasmPath: appPath('vendor/ghostty-vt.wasm') });
  }

  function sendWS(obj) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(obj));
    }
  }

  function rpc(method, payload) {
    return new Promise((resolve, reject) => {
      if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('not connected'));
      }
      const id = String(++state.rpcSeq);
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new Error(`rpc timeout: ${method}`));
      }, 20000);
      state.pending.set(id, { resolve, reject, timer });
      sendWS({ t: 'rpc', id, method, payload });
    });
  }

  function blockMethod(sessionId, blockId, method, args) {
    const payload = { session_id: sessionId, block_id: blockId, method };
    if (args !== undefined) payload.args = args;
    return rpc('block.method', payload);
  }

  function setConnUI(online, text) {
    $('conn-dot').className = 'dot ' + (online ? 'online' : 'offline');
    const txtEl = $('conn-label-text');
    if (txtEl) txtEl.textContent = text;
    const btn = $('conn-label');
    if (btn) btn.title = `${text} (클릭하여 클라이언트 이름 변경)`;
  }

  function resolveInitialHost() {
    try {
      const urlHost = (new URLSearchParams(location.search).get('host') || '').trim();
      if (urlHost) return urlHost;
    } catch {}
    try {
      const tabHost = (sessionStorage.getItem('rexweb.host') || '').trim();
      if (tabHost) return tabHost;
    } catch {}
    try {
      const savedHost = (localStorage.getItem('rexweb.host') || '').trim();
      if (savedHost) return savedHost;
    } catch {}
    return 'local';
  }

  function updateDocumentTitle() {
    document.title = state.host && state.host !== 'local'
      ? `Rex Web · ${state.host}`
      : 'Rex Web';
  }

  function saveHostSelection(host) {
    const normalized = (host || '').trim() || 'local';
    state.host = normalized;
    try {
      sessionStorage.setItem('rexweb.host', normalized);
      localStorage.setItem('rexweb.host', normalized);
    } catch {}
    try {
      const params = new URLSearchParams(location.search);
      if (normalized === 'local') params.delete('host');
      else params.set('host', normalized);
      const qs = params.toString();
      const nextUrl = qs ? appPath(`?${qs}`) : appPath('/');
      history.replaceState(null, '', nextUrl);
    } catch {}
    updateDocumentTitle();
  }

  function loadCollapsedHosts() {
    try {
      const raw = localStorage.getItem('rexweb.collapsedHosts');
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return new Set(arr.map(x => String(x).toLowerCase()));
      }
    } catch {}
    return new Set();
  }

  function saveCollapsedHosts() {
    try {
      localStorage.setItem('rexweb.collapsedHosts', JSON.stringify(Array.from(state.collapsedHosts)));
    } catch {}
  }

  function toggleHostCollapsed(hostLabel) {
    const key = (hostLabel || 'local').toLowerCase();
    if (state.collapsedHosts.has(key)) state.collapsedHosts.delete(key);
    else state.collapsedHosts.add(key);
    saveCollapsedHosts();
    renderSidebar();
  }

  function syncActiveHostSessions() {
    const activeKey = (state.host || 'local').toLowerCase();
    let entry = state.hosts.find(h => (h.label || '').toLowerCase() === activeKey);
    if (!entry) {
      entry = {
        label: state.host || 'local',
        display_name: state.host || 'local',
        local: activeKey === 'local',
        online: true,
        sessions: [],
      };
      state.hosts.push(entry);
    }
    entry.online = true;
    entry.sessions = state.sessions.map(s => ({
      session_id: s.session_id,
      label: s.label || '',
    }));
  }

  async function loadHosts(notify = false) {
    try {
      const resp = await fetch(appPath('api/hosts'), {
        method: 'GET',
        credentials: 'same-origin',
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (data && Array.isArray(data.hosts) && data.hosts.length > 0) {
        state.hosts = data.hosts;
        if (state.connected) {
          syncActiveHostSessions();
        }
        renderSidebar();
      }
      if (notify) {
        showToast(`호스트 목록 갱신됨 (${state.hosts.length}개)`, { durationMs: 1800 });
      }
    } catch (err) {
      if (notify) {
        showToast(`호스트 목록 조회 실패: ${err.message || err}`, { durationMs: 3000 });
      }
    }
  }

  function resetWorkspaceForHostSwitch() {
    for (const [, p] of state.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('host switched'));
    }
    state.pending.clear();

    for (const [, rec] of state.panes) {
      if (rec.ro) {
        try { rec.ro.disconnect(); } catch {}
      }
      if (rec.wt && rec.wt.destroy) {
        try { rec.wt.destroy(); } catch {}
      }
      if (rec.core && rec.core.dispose) {
        try { rec.core.dispose(); } catch {}
      }
    }
    state.panes.clear();
    state.sessions = [];
    state.views.clear();
    state.activeSessionId = null;
    state.activeWindowId = null;
    state.focusedBlockId = null;
    state.zoomedBlockId = null;
    state.blockStatus.clear();
    state.blockStatusRecords.clear();
    state.ackedStatus.clear();
    state.blockPorts.clear();
    state.blockTitles.clear();
    state.blockCreators = [];
    state.flavorMeta.clear();
    state.keymapBindings = [];
    state.lastLayoutKey = null;
    state.clientId = null;
    renderSidebar();
    renderTabs();
    renderWorkspace();
    renderPorts();
  }

  function switchHost(nextHost) {
    const target = (nextHost || '').trim() || 'local';
    if (target.toLowerCase() === (state.host || 'local').toLowerCase() && state.ws) {
      return;
    }
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    saveHostSelection(target);
    const prevWs = state.ws;
    state.ws = null;
    state.connected = false;
    if (prevWs) {
      try { prevWs.close(); } catch {}
    }
    resetWorkspaceForHostSwitch();
    connectWS();
  }

  function connectWS() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const savedLabel = (localStorage.getItem('rexweb.clientLabel') || '').trim();
    const params = new URLSearchParams();
    if (savedLabel) params.set('label', savedLabel);
    if (state.host && state.host !== 'local') params.set('host', state.host);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const ws = new WebSocket(`${proto}://${location.host}${appPath('ws')}${qs}`);
    state.ws = ws;
    setConnUI(false, state.host !== 'local' ? `${state.host} 연결 중...` : '연결 중...');

    ws.onopen = () => {
      if (state.ws !== ws) return;
      state.connected = true;
    };

    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.connected = false;
      setConnUI(false, '재연결 중...');
      for (const [, p] of state.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('disconnected'));
      }
      state.pending.clear();
      state.reconnectTimer = setTimeout(connectWS, 1500);
    };

    ws.onmessage = ev => {
      if (state.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleMessage(msg);
    };
  }

  async function handleMessage(msg) {
    switch (msg.t) {
      case 'ready':
        state.clientId = msg.client_id;
        state.label = msg.label || 'browser';
        if (msg.host) {
          state.host = msg.host;
          updateDocumentTitle();
        }
        setConnUI(true, state.label);
        await bootstrap();
        break;

      case 'rpc_res': {
        const p = state.pending.get(msg.id);
        if (!p) break;
        state.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error));
        else p.resolve(msg.payload);
        break;
      }

      case 'stream_data': {
        const pane = state.panes.get(msg.block_id);
        if (!pane || !pane.wt) break;
        const bytes = b64ToBytes(msg.data);
        pane.writing++;
        try {
          if (msg.snapshot) {
            if (msg.cols > 0 && msg.rows > 0) {
              pane.lastCols = msg.cols;
              pane.lastRows = msg.rows;
              try { pane.wt.resize(msg.cols, msg.rows); } catch {}
            }
            pane.wt.reset && pane.wt.reset();
          }
          pane.wt.write(bytes);
        } finally {
          pane.writing--;
        }
        break;
      }

      case 'stream_rex1': {
        const pane = state.panes.get(msg.block_id);
        if (!pane || !pane.wt || !msg.msg) break;
        if (msg.msg.type === 'resize' && msg.msg.cols > 0 && msg.msg.rows > 0) {
          pane.lastRexCols = msg.msg.cols;
          pane.lastRexRows = msg.msg.rows;
          try { pane.wt.resize(msg.msg.cols, msg.msg.rows); } catch {}
        }
        break;
      }

      case 'stream_err':
        renderBlockFallback(msg.block_id, msg.error || '스트림을 열 수 없습니다.');
        break;

      case 'write_err': {
        const pane = state.panes.get(msg.block_id);
        if (pane && pane.flavor && pane.flavor !== TERMINAL_FLAVOR && !pane.useBlockEventInput) {
          pane.useBlockEventInput = true;
        }
        break;
      }

      case 'event':
        handleRexEvent(msg.event);
        break;

      case 'events_dropped':
        await refreshSessions();
        if (state.activeSessionId) await refreshView(state.activeSessionId);
        break;

      case 'error':
        setConnUI(false, msg.message || '오류');
        if (state.host && state.host !== 'local') {
          showToast(`${state.host} 연결 실패: ${msg.message || '오류'}`, { durationMs: 4500 });
        }
        break;
    }
  }

  function lastSessionStorageKey() {
    return `rexweb.lastSessionId.${(state.host || 'local').toLowerCase()}`;
  }

  function saveLastSessionId(sessionId) {
    const key = lastSessionStorageKey();
    try {
      if (sessionId) {
        sessionStorage.setItem(key, sessionId);
        localStorage.setItem(key, sessionId);
      } else {
        sessionStorage.removeItem(key);
        localStorage.removeItem(key);
      }
    } catch {}
  }

  function pickInitialSessionId() {
    const key = lastSessionStorageKey();
    const candidates = [];
    try {
      const tabSid = sessionStorage.getItem(key);
      if (tabSid) candidates.push(tabSid);
    } catch {}
    try {
      const lastSid = localStorage.getItem(key);
      if (lastSid) candidates.push(lastSid);
    } catch {}
    for (const sid of candidates) {
      if (state.sessions.some(s => s.session_id === sid)) return sid;
    }
    return state.sessions.length ? state.sessions[0].session_id : null;
  }

  async function bootstrap() {
    try {
      await rpc('session.attach_all', { event_scope: 'all' });
    } catch {}
    refreshBlockCreators();
    refreshKeymap();
    await refreshSessions();
    if (state.pendingNewSession) {
      const payload = state.pendingNewSession;
      state.pendingNewSession = null;
      try {
        const res = await rpc('session.create', payload);
        await refreshSessions();
        if (res && res.session_id) {
          await selectSession(res.session_id);
          loadHosts();
          return;
        }
      } catch (err) {
        showToast(`세션 생성 실패: ${err.message || err}`, { durationMs: 3500 });
      }
    }
    if (state.pendingSelectSessionId) {
      const wanted = state.pendingSelectSessionId;
      state.pendingSelectSessionId = null;
      if (state.sessions.some(s => s.session_id === wanted)) {
        await selectSession(wanted);
        loadHosts();
        return;
      }
    }
    if (!state.activeSessionId && state.sessions.length > 0) {
      const target = pickInitialSessionId();
      if (target) await selectSession(target);
    } else if (state.activeSessionId) {
      await selectSession(state.activeSessionId);
    }
    loadHosts();
  }

  async function refreshSessions() {
    const res = await rpc('session.list', {});
    state.sessions = (res && res.sessions) || [];
    if (state.activeSessionId && !state.sessions.some(s => s.session_id === state.activeSessionId)) {
      state.activeSessionId = state.sessions.length ? state.sessions[0].session_id : null;
      state.activeWindowId = null;
      state.focusedBlockId = null;
      saveLastSessionId(state.activeSessionId);
    }
    syncActiveHostSessions();
    renderSidebar();
  }

  async function selectSession(sessionId) {
    state.activeSessionId = sessionId;
    state.zoomedBlockId = null;
    saveLastSessionId(sessionId);
    try { await rpc('session.attach', { session_id: sessionId }); } catch {}
    await refreshView(sessionId);
    renderSidebar();
  }

  async function refreshView(sessionId) {
    const view = await rpc('session.view', { session_id: sessionId });
    state.views.set(sessionId, view);
    if (sessionId !== state.activeSessionId) return;

    const windows = view.windows || [];
    if (!state.activeWindowId || !windows.some(w => w.window_id === state.activeWindowId)) {
      state.activeWindowId = view.active_window_id || (windows[0] && windows[0].window_id) || null;
    }
    const win = windows.find(w => w.window_id === state.activeWindowId);
    if (win) {
      if (!state.focusedBlockId || !windowHasBlock(win, state.focusedBlockId)) {
        state.focusedBlockId = win.focused_block_id || firstBlockInWindow(win);
      }
      fetchWindowMeta(sessionId, win);
    } else {
      state.focusedBlockId = null;
    }
    renderTabs();
    renderWorkspace();
    renderPorts();
  }

  function windowBlocks(win) {
    const out = [];
    for (const layer of (win.layers || [])) {
      for (const b of (layer.blocks || [])) out.push(b);
    }
    return out;
  }

  function windowHasBlock(win, blockId) {
    return windowBlocks(win).some(b => b.block_id === blockId);
  }

  function firstBlockInWindow(win) {
    const bs = windowBlocks(win);
    return bs.length ? bs[0].block_id : null;
  }

  async function fetchWindowMeta(sessionId, win) {
    for (const b of windowBlocks(win)) {
      const fl = b.flavor || b.type || TERMINAL_FLAVOR;
      if (flavorSupportsMethod(fl, 'title')) {
        blockMethod(sessionId, b.block_id, 'title', {})
          .then(res => {
            if (res && typeof res.title === 'string') {
              state.blockTitles.set(b.block_id, res.title);
              updatePaneHeader(b.block_id);
            }
          }).catch(() => {});
      }
      if (flavorSupportsMethod(fl, 'program_status')) {
        blockMethod(sessionId, b.block_id, 'program_status', {})
          .then(res => {
            updateBlockStatus(b.block_id, res && res.records);
          }).catch(() => {});
      }
      if (flavorSupportsMethod(fl, 'ports')) {
        blockMethod(sessionId, b.block_id, 'ports', {})
          .then(res => {
            state.blockPorts.set(b.block_id, (res && res.ports) || []);
            renderPorts();
          }).catch(() => {});
      }
    }
  }

  const ACKED_STATUS_KEY = 'rexweb.ackedStatus';
  const STATUS_RANK = { blocked: 4, error: 3, working: 2, done: 1, idle: 0 };

  function loadAckedStatus() {
    try {
      const raw = JSON.parse(localStorage.getItem(ACKED_STATUS_KEY) || '{}');
      if (raw && typeof raw === 'object') {
        for (const [bid, keys] of Object.entries(raw)) {
          if (Array.isArray(keys) && keys.length) {
            state.ackedStatus.set(bid, new Set(keys.filter(k => typeof k === 'string')));
          }
        }
      }
    } catch {}
  }

  function saveAckedStatus() {
    try {
      const entries = Array.from(state.ackedStatus.entries()).slice(-100);
      const out = {};
      for (const [bid, set] of entries) {
        if (set.size > 0) out[bid] = Array.from(set).slice(-16);
      }
      localStorage.setItem(ACKED_STATUS_KEY, JSON.stringify(out));
    } catch {}
  }

  function isDismissibleStatus(rec) {
    return Boolean(rec && (rec.state === 'done' || rec.state === 'error'));
  }

  function statusAckKey(rec) {
    if (!rec) return '';
    return `${rec.state}|${rec.updated_at || ''}|${rec.id || ''}|${rec.msg || ''}|${rec.title || ''}`;
  }

  loadAckedStatus();

  function recomputeBlockStatus(blockId) {
    const records = state.blockStatusRecords.get(blockId) || [];
    const acked = state.ackedStatus.get(blockId);
    let best = null;
    for (const r of records) {
      if (!r || !r.state) continue;
      if (isDismissibleStatus(r) && acked && acked.has(statusAckKey(r))) continue;
      if (!best || (STATUS_RANK[r.state] || 0) > (STATUS_RANK[best.state] || 0)) {
        best = r;
      }
    }
    if (!best) state.blockStatus.delete(blockId);
    else state.blockStatus.set(blockId, best);
  }

  function updateBlockStatus(blockId, records) {
    if (!records || !records.length) {
      state.blockStatusRecords.delete(blockId);
      state.blockStatus.delete(blockId);
    } else {
      state.blockStatusRecords.set(blockId, records);
      recomputeBlockStatus(blockId);
    }
    renderSidebar();
    renderTabs();
    updatePaneHeader(blockId);
  }

  function acknowledgeBlockStatus(blockId) {
    if (!blockId) return;
    const records = state.blockStatusRecords.get(blockId);
    if (!records || !records.length) return;
    let acked = state.ackedStatus.get(blockId);
    let changed = false;
    for (const r of records) {
      if (!isDismissibleStatus(r)) continue;
      const key = statusAckKey(r);
      if (!acked) {
        acked = new Set();
        state.ackedStatus.set(blockId, acked);
      }
      if (!acked.has(key)) {
        acked.add(key);
        changed = true;
      }
    }
    if (!changed) return;
    saveAckedStatus();
    recomputeBlockStatus(blockId);
    renderSidebar();
    renderTabs();
    updatePaneHeader(blockId);
  }

  function acknowledgeWindowStatus(win) {
    if (!win) return;
    for (const b of windowBlocks(win)) {
      acknowledgeBlockStatus(b.block_id);
    }
  }

  function aggregateStatus(blockIds) {
    let best = null;
    for (const id of blockIds) {
      const st = state.blockStatus.get(id);
      if (st && (!best || (STATUS_RANK[st.state] || 0) > (STATUS_RANK[best.state] || 0))) best = st;
    }
    return best;
  }

  let viewRefreshTimer = null;
  let pendingRefreshSessions = false;
  let pendingRefreshViewSid = null;
  function scheduleRefresh(sessionId, needSessions = true) {
    if (needSessions) pendingRefreshSessions = true;
    if (sessionId) pendingRefreshViewSid = sessionId;
    clearTimeout(viewRefreshTimer);
    viewRefreshTimer = setTimeout(async () => {
      const doSessions = pendingRefreshSessions;
      const sid = pendingRefreshViewSid;
      pendingRefreshSessions = false;
      pendingRefreshViewSid = null;
      const prevActive = state.activeSessionId;
      if (doSessions) await refreshSessions();
      if (state.activeSessionId !== prevActive) {
        if (state.activeSessionId) await selectSession(state.activeSessionId);
        else {
          renderTabs();
          renderWorkspace();
          renderPorts();
        }
      } else if (sid && sid === state.activeSessionId) {
        await refreshView(sid);
      }
    }, 80);
  }

  function applyProgramStatus(bid, records) {
    const prevKey = statusAckKey(state.blockStatus.get(bid));
    updateBlockStatus(bid, records);
    const cur = state.blockStatus.get(bid);
    const curKey = statusAckKey(cur);
    if (state.notifyEnabled && cur && curKey !== prevKey) {
      if (cur.state === 'blocked' || cur.state === 'done' || cur.state === 'error') {
        showNotification(`Rex (${cur.state})`, cur.msg || cur.title || cur.app || '상태 변경');
      }
    }
  }

  function handleRexEvent(ev) {
    if (!ev || !ev.payload) return;
    const top = ev.payload;
    const topType = top.type || ev.event || '';
    const topPayload = (top.payload && typeof top.payload === 'object') ? top.payload : top;

    let sid = ev.session_id || topPayload.session_id || top.session_id || null;
    let inner = top;
    let innerType = topType;
    let innerPayload = topPayload;
    if (topType === 'session_event' && topPayload && topPayload.event) {
      inner = topPayload.event;
      innerType = inner.type || '';
      innerPayload = (inner.payload && typeof inner.payload === 'object') ? inner.payload : inner;
    }

    if (topType === 'client_prompt_requested' || innerType === 'client_prompt_requested') {
      openClientPrompt(topType === 'client_prompt_requested' ? topPayload : innerPayload);
      return;
    }
    if (topType === 'client_prompt_ended' || innerType === 'client_prompt_ended') {
      const p = topType === 'client_prompt_ended' ? topPayload : innerPayload;
      closeClientPrompt(p && p.call_id, false);
      return;
    }
    if (
      topType === 'block_creators_changed' || topType === 'creator_changed' ||
      innerType === 'block_creators_changed' || innerType === 'creator_changed'
    ) {
      refreshBlockCreators();
      return;
    }
    if (topType === 'keymap_changed' || innerType === 'keymap_changed') {
      refreshKeymap();
      return;
    }
    if (topType === 'hosts_changed' || innerType === 'hosts_changed') {
      loadHosts();
      return;
    }

    if (innerType === 'block_event') {
      const bid = innerPayload.block_id || ev.block_id || null;
      const name = innerPayload.name || '';
      const bp = (innerPayload.payload && typeof innerPayload.payload === 'object') ? innerPayload.payload : innerPayload;

      if (name === 'title_changed' && bid && typeof bp.title === 'string') {
        state.blockTitles.set(bid, bp.title);
        updatePaneHeader(bid);
        return;
      }
      if (name === 'ports_changed' && bid) {
        state.blockPorts.set(bid, Array.isArray(bp.ports) ? bp.ports : []);
        renderPorts();
        return;
      }
      if (name === 'program_status_changed' || name === 'program_status_removed') {
        if (bid) {
          if (Array.isArray(bp.records)) {
            applyProgramStatus(bid, bp.records);
          } else if (sid) {
            blockMethod(sid, bid, 'program_status', {})
              .then(res => applyProgramStatus(bid, res && res.records))
              .catch(() => {});
          }
        }
        return;
      }
      if (name === 'desktop_notification' || name === 'kitty_desktop_notification') {
        if (state.notifyEnabled) {
          showNotification(bp.title || 'Rex', bp.body || '');
        }
        return;
      }
      if (name === 'clipboard_written') {
        if (typeof bp.text === 'string' && bp.text.length > 0) {
          copyTextToClipboard(bp.text, { dedupe: true });
        } else if (bp.bytes > 0 && sid && bid) {
          readRexClipboard(sid, bid, bp.id).then(text => {
            if (text) copyTextToClipboard(text, { dedupe: true });
          }).catch(() => {});
        }
        return;
      }
      return;
    }

    const bid = innerPayload.block_id || ev.block_id || null;
    if (innerType === 'program_status_changed' || Array.isArray(innerPayload.records)) {
      if (bid && Array.isArray(innerPayload.records)) {
        applyProgramStatus(bid, innerPayload.records);
        return;
      }
    }
    if (innerType === 'ports_changed' || Array.isArray(innerPayload.ports)) {
      if (bid) {
        state.blockPorts.set(bid, innerPayload.ports || []);
        renderPorts();
        return;
      }
    }
    if (innerType === 'title_changed' && bid && typeof innerPayload.title === 'string') {
      state.blockTitles.set(bid, innerPayload.title);
      updatePaneHeader(bid);
      return;
    }
    if (innerType === 'desktop_notification' && state.notifyEnabled) {
      showNotification(innerPayload.title || 'Rex', innerPayload.body || '');
      return;
    }
    if (innerType === 'bell' || innerType === 'block_owner_changed' || innerType === 'client_changed') {
      return;
    }

    if (
      topType === 'session_created' ||
      topType === 'session_destroyed' ||
      topType === 'session_label_changed' ||
      topType === 'session_moved'
    ) {
      scheduleRefresh(sid === state.activeSessionId ? sid : null, true);
      return;
    }
    if (sid && sid !== state.activeSessionId) {
      return;
    }

    scheduleRefresh(sid || state.activeSessionId, false);
  }

  function showNotification(title, body) {
    if ('Notification' in window && Notification.permission === 'granted') {
      try { new Notification(title, { body }); } catch {}
    }
  }

  let toastTimer = null;
  function hideToast() {
    clearTimeout(toastTimer);
    toastTimer = null;
    const el = $('toast');
    if (el) {
      el.hidden = true;
      el.replaceChildren();
    }
  }

  function showToast(message, opts = {}) {
    const el = $('toast');
    if (!el) return;
    clearTimeout(toastTimer);
    el.replaceChildren();
    const msg = document.createElement('span');
    msg.textContent = message;
    el.appendChild(msg);
    if (opts.actionLabel && typeof opts.onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-btn';
      btn.textContent = opts.actionLabel;
      btn.onclick = () => {
        hideToast();
        opts.onAction();
      };
      el.appendChild(btn);
    }
    el.hidden = false;
    toastTimer = setTimeout(hideToast, opts.durationMs || 1600);
  }

  function execCopyFallback(text) {
    const prevActive = document.activeElement;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none;';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    if (prevActive && typeof prevActive.focus === 'function' && prevActive.isConnected) {
      try { prevActive.focus({ preventScroll: true }); } catch {}
    }
    return ok;
  }

  let lastCopied = { text: '', at: 0 };
  async function copyTextToClipboard(text, opts = {}) {
    if (!text) return false;
    const now = Date.now();
    if (opts.dedupe && text === lastCopied.text && now - lastCopied.at < 800) {
      return true;
    }
    lastCopied = { text, at: now };

    let ok = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {}
    }
    if (!ok) {
      ok = execCopyFallback(text);
    }
    if (ok) {
      return true;
    }
    showToast('자동 복사가 차단되었습니다', {
      actionLabel: '복사',
      durationMs: 6000,
      onAction: () => copyTextToClipboard(text, { dedupe: false }),
    });
    return false;
  }

  async function readRexClipboard(sessionId, blockId, copyId) {
    let offset = 0;
    let out = '';
    const enc = new TextEncoder();
    for (let i = 0; i < 32; i++) {
      const args = { offset, max_bytes: 262144 };
      if (typeof copyId === 'number' && copyId > 0) args.id = copyId;
      const res = await blockMethod(sessionId, blockId, 'clipboard_read', args);
      if (!res || typeof res.data !== 'string') break;
      out += res.data;
      if (res.eof || res.data.length === 0) break;
      offset += enc.encode(res.data).length;
      if (offset >= 4 * 1024 * 1024) break;
    }
    return out;
  }

  function getPaneSelectionText(rec) {
    if (!rec) return '';
    if (rec.wt && typeof rec.wt.getSelectionText === 'function') {
      try {
        const t = rec.wt.getSelectionText();
        if (t) return t;
      } catch {}
    }
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && rec.body && (rec.body.contains(sel.anchorNode) || rec.body.contains(sel.focusNode))) {
      return sel.toString();
    }
    return '';
  }

  function sendPasteToPane(rec, text) {
    if (!rec || !text) return;
    if (rec.wt && rec.wt.input && typeof rec.wt.input.sendPaste === 'function') {
      rec.wt.input.sendPaste(text);
    } else {
      sendWS({ t: 'write', session_id: rec.sessionId, block_id: rec.blockId, data: text });
    }
  }

  async function pasteToPane(rec) {
    if (!rec) return;
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      showToast('클립보드 읽기를 지원하지 않는 환경입니다 (Ctrl+V를 사용해 주세요)', { durationMs: 2500 });
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (text) sendPasteToPane(rec, text);
    } catch {
      showToast('클립보드 읽기 권한이 필요합니다 (Ctrl+V를 사용해 주세요)', { durationMs: 2500 });
    }
    focusActiveTerminal();
  }

  function hideContextMenu() {
    const menu = $('term-context-menu');
    if (menu) {
      menu.hidden = true;
      menu.replaceChildren();
    }
  }

  function openContextMenu(rec, clientX, clientY) {
    const menu = $('term-context-menu');
    if (!menu || !rec) return;
    const selectedText = getPaneSelectionText(rec);

    menu.replaceChildren();
    const addItem = (label, hint, fn, disabled = false) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctx-item';
      btn.disabled = disabled;
      const lbl = document.createElement('span');
      lbl.textContent = label;
      btn.appendChild(lbl);
      if (hint) {
        const h = document.createElement('span');
        h.className = 'ctx-hint';
        h.textContent = hint;
        btn.appendChild(h);
      }
      btn.onclick = async e => {
        e.stopPropagation();
        hideContextMenu();
        await fn();
      };
      menu.appendChild(btn);
    };
    const addSep = () => {
      const d = document.createElement('div');
      d.className = 'ctx-sep';
      menu.appendChild(d);
    };

    addItem('복사', 'Ctrl+Shift+C', async () => {
      if (selectedText) await copyTextToClipboard(selectedText);
      focusActiveTerminal();
    }, !selectedText);
    addItem('붙여넣기', 'Ctrl+Shift+V', () => pasteToPane(rec));
    addItem('전체 선택', '', () => {
      if (rec.wt && typeof rec.wt.selectAll === 'function') rec.wt.selectAll();
    });
    addItem('화면 지우기', '', () => {
      blockMethod(rec.sessionId, rec.blockId, 'clear', {}).catch(() => {});
      focusActiveTerminal();
    });
    addSep();
    const canTransfer = flavorSupportsMethod(rec.flavor, 'upload_begin') || rec.flavor === TERMINAL_FLAVOR;
    if (canTransfer) {
      addItem('파일 업로드...', '', () => {
        state.pendingUploadTarget = { sessionId: rec.sessionId, blockId: rec.blockId };
        const inp = $('file-upload-input');
        if (inp) {
          inp.value = '';
          inp.click();
        }
      });
      addItem('파일 다운로드...', '', () => openDownloadDialog(rec));
      addSep();
    }
    addItem('오른쪽 분할', 'Alt+D', () => splitBlock(rec.blockId, 'right'));
    addItem('아래 분할', 'Alt+Shift+D', () => splitBlock(rec.blockId, 'below'));
    addItem('패인 닫기', 'Alt+W', () => closeBlock(rec.blockId));

    menu.hidden = false;
    const mw = menu.offsetWidth || 180;
    const mh = menu.offsetHeight || 220;
    const left = Math.max(6, Math.min(clientX, window.innerWidth - mw - 6));
    const top = Math.max(6, Math.min(clientY, window.innerHeight - mh - 6));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  document.addEventListener('mousedown', e => {
    const menu = $('term-context-menu');
    if (menu && !menu.hidden && !menu.contains(e.target)) {
      hideContextMenu();
    }
  });
  window.addEventListener('blur', hideContextMenu);
  window.addEventListener('resize', hideContextMenu);

  function sessionShortLabel(name, idx) {
    const trimmed = (name || '').trim();
    if (!trimmed) return String(idx + 1);
    return Array.from(trimmed).slice(0, 2).join('').toUpperCase();
  }

  let draggingSessionId = null;

  const SVG_MONITOR = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.5"/><path d="M5.5 13.5h5M8 11v2.5"/></svg>';
  const SVG_GLOBE = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M2.2 8h11.6M8 2a9.5 9.5 0 0 1 0 12M8 2a9.5 9.5 0 0 0 0 12"/></svg>';
  const SVG_SQUARE_PLUS = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2"/><path d="M8 5.25v5.5M5.25 8h5.5"/></svg>';
  const SVG_CHEVRON_DOWN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.25 6.25 8 10l3.75-3.75"/></svg>';

  function renderSidebar() {
    const list = $('session-list');
    list.replaceChildren();
    const clearSessionDragIndicators = () => {
      for (const el of list.querySelectorAll('.session-item')) {
        el.classList.remove('drag-over', 'drag-over-before', 'drag-over-after');
      }
    };

    const activeHostKey = (state.host || 'local').toLowerCase();
    const hostList = Array.isArray(state.hosts) && state.hosts.length > 0
      ? state.hosts.slice()
      : [{ label: 'local', display_name: 'local', local: true, online: true, sessions: state.sessions }];
    if (!hostList.some(h => (h.label || '').toLowerCase() === activeHostKey)) {
      hostList.push({
        label: state.host || 'local',
        display_name: state.host || 'local',
        local: activeHostKey === 'local',
        online: true,
        sessions: state.sessions,
      });
    }

    hostList.forEach(host => {
      const hostKey = (host.label || 'local').toLowerCase();
      const isActiveHost = hostKey === activeHostKey;
      const isCollapsed = state.collapsedHosts.has(hostKey);

      const group = document.createElement('div');
      group.className = 'host-group' +
        (isActiveHost ? ' active-host' : '') +
        (isCollapsed ? ' collapsed' : '');
      group.dataset.host = host.label;

      const head = document.createElement('div');
      head.className = 'host-group-head';
      const hostTitle = host.display_name || host.label || 'local';
      head.title = host.endpoints && host.endpoints.length > 0
        ? `${hostTitle} (${host.endpoints.join(', ')})`
        : hostTitle;

      const icon = document.createElement('span');
      icon.className = 'host-icon';
      icon.innerHTML = host.local ? SVG_MONITOR : SVG_GLOBE;
      head.appendChild(icon);

      const hname = document.createElement('span');
      hname.className = 'host-name';
      hname.textContent = hostTitle;
      head.appendChild(hname);

      const hacts = document.createElement('div');
      hacts.className = 'host-actions';

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'host-add-btn';
      addBtn.title = `${hostTitle}에 새 세션 추가`;
      addBtn.innerHTML = SVG_SQUARE_PLUS;
      addBtn.onclick = e => {
        e.stopPropagation();
        openNewSessionDialog(host.label, hostTitle);
      };
      hacts.appendChild(addBtn);

      const chev = document.createElement('span');
      chev.className = 'host-chevron';
      chev.innerHTML = SVG_CHEVRON_DOWN;
      hacts.appendChild(chev);

      head.appendChild(hacts);
      head.onclick = () => toggleHostCollapsed(host.label);
      group.appendChild(head);

      const sessionsWrap = document.createElement('div');
      sessionsWrap.className = 'host-sessions';

      const sessions = isActiveHost ? state.sessions : (Array.isArray(host.sessions) ? host.sessions : []);

      if (!isActiveHost && host.online === false) {
        const off = document.createElement('div');
        off.className = 'host-meta-row offline';
        off.textContent = '오프라인 (클릭하여 재시도)';
        off.onclick = () => loadHosts(true);
        sessionsWrap.appendChild(off);
      } else if (sessions.length === 0) {
        const emp = document.createElement('div');
        emp.className = 'host-meta-row';
        emp.textContent = '세션 없음';
        sessionsWrap.appendChild(emp);
      } else {
        sessions.forEach((s, idx) => {
          const item = document.createElement('div');
          item.className = 'session-item' + (isActiveHost && s.session_id === state.activeSessionId ? ' active' : '');
          item.draggable = isActiveHost;
          item.dataset.sessionId = s.session_id;
          const displayName = s.label || s.session_id.slice(0, 14);
          item.title = displayName;

          const view = isActiveHost ? state.views.get(s.session_id) : null;
          const bids = view ? (view.windows || []).flatMap(windowBlocks).map(b => b.block_id) : [];
          const st = isActiveHost ? aggregateStatus(bids) : null;

          const dot = document.createElement('span');
          dot.className = 'dot ' + (st ? st.state : 'idle');
          item.appendChild(dot);

          const shortEl = document.createElement('span');
          shortEl.className = 'session-short';
          shortEl.textContent = sessionShortLabel(displayName, idx);
          item.appendChild(shortEl);

          const name = document.createElement('span');
          name.className = 'session-name';
          name.textContent = displayName;
          item.appendChild(name);

          if (isActiveHost) {
            const acts = document.createElement('div');
            acts.className = 'session-actions';

            const btnRen = document.createElement('button');
            btnRen.className = 'mini-btn';
            btnRen.textContent = '✎';
            btnRen.title = '이름 변경';
            btnRen.onclick = async e => {
              e.stopPropagation();
              const next = prompt('세션 이름:', s.label || '');
              if (next && next.trim()) {
                await rpc('session.set_label', { session_id: s.session_id, label: next.trim() });
                await refreshSessions();
              }
            };

            const btnDel = document.createElement('button');
            btnDel.className = 'mini-btn';
            btnDel.textContent = '×';
            btnDel.title = '세션 삭제';
            btnDel.onclick = async e => {
              e.stopPropagation();
              if (!confirm(`세션 "${s.label || s.session_id}"을 닫을까요?`)) return;
              await rpc('session.destroy', { session_id: s.session_id });
              await refreshSessions();
              if (state.activeSessionId) await selectSession(state.activeSessionId);
              else renderWorkspace();
            };

            acts.append(btnRen, btnDel);
            item.appendChild(acts);
            item.onclick = () => selectSession(s.session_id);

            item.addEventListener('dragstart', e => {
              if (e.target && e.target.closest && e.target.closest('button')) {
                e.preventDefault();
                return;
              }
              draggingSessionId = s.session_id;
              item.classList.add('dragging');
              if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('application/x-rex-session', s.session_id);
              }
            });
            item.addEventListener('dragend', () => {
              draggingSessionId = null;
              item.classList.remove('dragging');
              clearSessionDragIndicators();
            });
            item.addEventListener('dragover', e => {
              if (draggingSessionId) {
                if (draggingSessionId === s.session_id) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                const rect = item.getBoundingClientRect();
                const before = e.clientY < rect.top + rect.height / 2;
                clearSessionDragIndicators();
                item.classList.add(before ? 'drag-over-before' : 'drag-over-after');
                return;
              }
              if (draggingWindowId && s.session_id !== state.activeSessionId) {
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                item.classList.add('drag-over');
              }
            });
            item.addEventListener('dragleave', e => {
              if (e.relatedTarget && item.contains(e.relatedTarget)) return;
              item.classList.remove('drag-over', 'drag-over-before', 'drag-over-after');
            });
            item.addEventListener('drop', async e => {
              if (draggingSessionId) {
                e.preventDefault();
                const srcSid = draggingSessionId;
                const rect = item.getBoundingClientRect();
                const before = e.clientY < rect.top + rect.height / 2;
                clearSessionDragIndicators();
                draggingSessionId = null;
                if (!srcSid || srcSid === s.session_id) return;

                const srcIdx = state.sessions.findIndex(x => x.session_id === srcSid);
                if (srcIdx < 0) return;
                const beforeSid = before
                  ? s.session_id
                  : (idx + 1 < state.sessions.length ? state.sessions[idx + 1].session_id : null);
                if (beforeSid === srcSid) return;
                try {
                  const payload = { session_id: srcSid };
                  if (beforeSid) payload.before_session_id = beforeSid;
                  await rpc('session.move', payload);
                  await refreshSessions();
                } catch (err) {
                  showToast(`세션 순서 변경 실패: ${err.message || err}`, { durationMs: 3000 });
                }
                return;
              }
              if (draggingWindowId && s.session_id !== state.activeSessionId) {
                e.preventDefault();
                clearSessionDragIndicators();
                const srcWinId = draggingWindowId;
                const fromSid = state.activeSessionId;
                draggingWindowId = null;
                if (!fromSid || fromSid === s.session_id) return;
                await transferWindowToSession(fromSid, srcWinId, s.session_id);
              }
            });
          } else {
            item.onclick = () => {
              state.pendingSelectSessionId = s.session_id;
              switchHost(host.label);
            };
          }

          sessionsWrap.appendChild(item);
        });
      }

      group.appendChild(sessionsWrap);
      list.appendChild(group);
    });
  }

  let draggingWindowId = null;
  let draggingBlockId = null;

  async function transferWindowToSession(fromSid, windowId, toSid) {
    try {
      const fromView = state.views.get(fromSid);
      const win = fromView && (fromView.windows || []).find(w => w.window_id === windowId);
      const movedBlockIds = win ? windowBlocks(win).map(b => b.block_id) : [];

      await rpc('session.transfer_window', {
        session_id: fromSid,
        window_id: windowId,
        to_session_id: toSid,
        focus: true,
      });

      // Close streams opened under the old session so they reopen cleanly under toSid.
      for (const bid of movedBlockIds) {
        const rec = state.panes.get(bid);
        if (rec) {
          sendWS({ t: 'close_stream', block_id: bid });
          if (rec.ro) rec.ro.disconnect();
          if (rec.wt && rec.wt.destroy) {
            try { rec.wt.destroy(); } catch {}
          }
          if (rec.core && rec.core.dispose) {
            try { rec.core.dispose(); } catch {}
          }
          state.panes.delete(bid);
        }
      }
      state.lastLayoutKey = null;
      state.activeWindowId = windowId;
      await selectSession(toSid);
      const dest = state.sessions.find(x => x.session_id === toSid);
      showToast(`탭을 "${(dest && dest.label) || toSid.slice(0, 10)}" 세션으로 이동했습니다`, { durationMs: 2200 });
    } catch (err) {
      showToast(`탭 이동 실패: ${err.message || err}`, { durationMs: 3500 });
    }
  }

  function clearPaneDropIndicators() {
    for (const el of document.querySelectorAll('.pane-drop-indicator')) {
      el.remove();
    }
  }

  function computePaneDropZone(rect, clientX, clientY) {
    const rx = (clientX - rect.left) / Math.max(1, rect.width);
    const ry = (clientY - rect.top) / Math.max(1, rect.height);
    if (rx >= 0.25 && rx <= 0.75 && ry >= 0.25 && ry <= 0.75) return 'swap';
    const dLeft = rx;
    const dRight = 1 - rx;
    const dTop = ry;
    const dBottom = 1 - ry;
    const m = Math.min(dLeft, dRight, dTop, dBottom);
    if (m === dLeft) return 'left';
    if (m === dRight) return 'right';
    if (m === dTop) return 'top';
    return 'bottom';
  }

  function showPaneDropIndicator(paneEl, zone) {
    let ind = paneEl.querySelector('.pane-drop-indicator');
    if (!ind) {
      ind = document.createElement('div');
      ind.className = 'pane-drop-indicator';
      paneEl.appendChild(ind);
    }
    if (ind.dataset.zone !== zone) {
      ind.dataset.zone = zone;
    }
  }

  async function moveOrSwapBlock(srcBlockId, targetBlockId, zone) {
    if (!state.activeSessionId || !srcBlockId || !targetBlockId || srcBlockId === targetBlockId) return;
    try {
      if (zone === 'swap') {
        await rpc('session.swap_blocks', {
          session_id: state.activeSessionId,
          block_id: srcBlockId,
          other_block_id: targetBlockId,
        });
      } else {
        const direction = (zone === 'top' || zone === 'bottom') ? 'vertical' : 'horizontal';
        const side = (zone === 'left' || zone === 'top') ? 'before' : 'after';
        await rpc('session.move_block', {
          session_id: state.activeSessionId,
          block_id: srcBlockId,
          anchor_block_id: targetBlockId,
          direction,
          side,
          ratio: 0.5,
        });
      }
      await refreshView(state.activeSessionId);
    } catch (err) {
      showToast(`패인 이동 실패: ${err.message || err}`, { durationMs: 3000 });
    }
  }

  function renderTabs() {
    const bar = $('tabs');
    bar.replaceChildren();
    const view = state.views.get(state.activeSessionId);
    if (!view) return;

    const wins = view.windows || [];
    const clearDragIndicators = () => {
      for (const el of bar.querySelectorAll('.tab')) {
        el.classList.remove('drag-over-before', 'drag-over-after');
      }
    };

    wins.forEach((w, idx) => {
      const tab = document.createElement('div');
      tab.className = 'tab' + (w.window_id === state.activeWindowId ? ' active' : '');
      tab.draggable = true;
      tab.dataset.windowId = w.window_id;

      const st = aggregateStatus(windowBlocks(w).map(b => b.block_id));
      const dot = document.createElement('span');
      dot.className = 'dot tab-dot ' + (st && st.state !== 'idle' ? st.state : 'empty');
      tab.appendChild(dot);

      const label = document.createElement('span');
      label.className = 'tab-label';
      label.textContent = w.label || 'Tab';
      label.title = w.label || 'Tab';
      tab.appendChild(label);

      const close = document.createElement('button');
      close.className = 'tab-close';
      close.textContent = '×';
      close.title = '탭 닫기';
      close.onclick = async e => {
        e.stopPropagation();
        await rpc('session.close_window', { session_id: state.activeSessionId, window_id: w.window_id });
        await refreshView(state.activeSessionId);
      };
      tab.appendChild(close);
      tab.onauxclick = async e => {
        if (e.button !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        await rpc('session.close_window', { session_id: state.activeSessionId, window_id: w.window_id });
        await refreshView(state.activeSessionId);
      };

      tab.onclick = async () => {
        state.activeWindowId = w.window_id;
        state.zoomedBlockId = null;
        state.focusedBlockId = w.focused_block_id || firstBlockInWindow(w);
        acknowledgeWindowStatus(w);
        rpc('session.focus_window', { session_id: state.activeSessionId, window_id: w.window_id }).catch(() => {});
        renderTabs();
        renderWorkspace();
        renderPorts();
      };
      tab.ondblclick = async () => {
        const next = prompt('탭 이름:', w.label || '');
        if (next && next.trim()) {
          await rpc('session.set_window_label', { session_id: state.activeSessionId, window_id: w.window_id, label: next.trim() });
          await refreshView(state.activeSessionId);
        }
      };

      tab.ondragstart = e => {
        draggingWindowId = w.window_id;
        tab.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', w.window_id);
        }
      };
      tab.ondragover = e => {
        if (!draggingWindowId || draggingWindowId === w.window_id) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        const rect = tab.getBoundingClientRect();
        const before = e.clientX < rect.left + rect.width / 2;
        clearDragIndicators();
        tab.classList.add(before ? 'drag-over-before' : 'drag-over-after');
      };
      tab.ondragleave = () => {
        tab.classList.remove('drag-over-before', 'drag-over-after');
      };
      tab.ondrop = async e => {
        e.preventDefault();
        const srcId = draggingWindowId || (e.dataTransfer && e.dataTransfer.getData('text/plain'));
        const rect = tab.getBoundingClientRect();
        const before = e.clientX < rect.left + rect.width / 2;
        clearDragIndicators();
        draggingWindowId = null;
        if (!srcId || srcId === w.window_id || !state.activeSessionId) return;

        const srcIdx = wins.findIndex(x => x.window_id === srcId);
        if (srcIdx < 0) return;

        const beforeWinId = before
          ? w.window_id
          : (wins[idx + 1] ? wins[idx + 1].window_id : null);

        if (beforeWinId === srcId) return;
        if (beforeWinId === null && srcIdx === wins.length - 1) return;
        if (beforeWinId !== null && wins[srcIdx + 1] && wins[srcIdx + 1].window_id === beforeWinId) return;

        const payload = {
          session_id: state.activeSessionId,
          window_id: srcId,
        };
        if (beforeWinId) payload.before_window_id = beforeWinId;
        await rpc('session.move_window', payload);
        await refreshView(state.activeSessionId);
      };
      tab.ondragend = () => {
        draggingWindowId = null;
        tab.classList.remove('dragging');
        clearDragIndicators();
      };

      bar.appendChild(tab);
    });
  }

  function renderPorts() {
    const bar = $('ports-bar');
    bar.replaceChildren();
    const view = state.views.get(state.activeSessionId);
    if (!view) return;
    const win = (view.windows || []).find(w => w.window_id === state.activeWindowId);
    if (!win) return;
    const seen = new Set();
    for (const b of windowBlocks(win)) {
      for (const p of (state.blockPorts.get(b.block_id) || [])) {
        if (seen.has(p.port)) continue;
        seen.add(p.port);
        const badge = document.createElement('span');
        badge.className = 'port-badge';
        badge.textContent = `:${p.port}`;
        badge.title = `${p.address}:${p.port}`;
        bar.appendChild(badge);
      }
    }
  }

  function leftmostBlock(node) {
    if (!node) return null;
    if (node.block_id) return node.block_id;
    if (node.split) return leftmostBlock(node.split.before) || leftmostBlock(node.split.after);
    return null;
  }

  function layoutNodeKey(node) {
    if (!node) return '';
    if (node.block_id) return `b:${node.block_id}`;
    if (node.split) {
      const dir = node.split.direction === 'vertical' ? 'v' : 'h';
      const ratio = Number(node.split.ratio ?? 0.5).toFixed(4);
      return `s:${dir}:${ratio}(${layoutNodeKey(node.split.before)},${layoutNodeKey(node.split.after)})`;
    }
    return '';
  }

  function collectLayoutBlockIds(node, out) {
    if (!node) return;
    if (node.block_id) {
      out.add(node.block_id);
      return;
    }
    if (node.split) {
      collectLayoutBlockIds(node.split.before, out);
      collectLayoutBlockIds(node.split.after, out);
    }
  }

  function renderWorkspace() {
    const wsEl = $('workspace');
    const view = state.views.get(state.activeSessionId);
    const win = view && (view.windows || []).find(w => w.window_id === state.activeWindowId);

    if (!win) {
      state.lastLayoutKey = null;
      teardownUnusedPanes(new Set());
      wsEl.replaceChildren($('empty-state') || makeEmpty());
      return;
    }

    const blockMap = new Map();
    for (const b of windowBlocks(win)) blockMap.set(b.block_id, b);

    const tiled = (win.layers || []).find(l => l.kind === 'tiled') || (win.layers || [])[0];
    if (!tiled || !tiled.layout) {
      state.lastLayoutKey = null;
      teardownUnusedPanes(new Set());
      wsEl.replaceChildren(makeEmpty('열려 있는 패인이 없습니다.'));
      return;
    }

    const zoomed = Boolean(state.zoomedBlockId && blockMap.has(state.zoomedBlockId));
    const visibleIds = new Set();
    if (zoomed) visibleIds.add(state.zoomedBlockId);
    else collectLayoutBlockIds(tiled.layout, visibleIds);

    const nextLayoutKey = `${state.activeSessionId}|${state.activeWindowId}|${zoomed ? `z:${state.zoomedBlockId}` : layoutNodeKey(tiled.layout)}`;
    const canReuseDOM = state.lastLayoutKey === nextLayoutKey &&
      visibleIds.size > 0 &&
      Array.from(visibleIds).every(id => {
        const rec = state.panes.get(id);
        return rec && rec.el && rec.el.isConnected && wsEl.contains(rec.el);
      });

    if (canReuseDOM) {
      teardownUnusedPanes(visibleIds);
      for (const id of visibleIds) {
        const b = blockMap.get(id) || { block_id: id, label: 'terminal' };
        buildPaneEl(state.activeSessionId, b);
        ensurePaneMounted(state.activeSessionId, id);
      }
      return;
    }

    const savedScroll = new Map();
    for (const id of visibleIds) {
      const rec = state.panes.get(id);
      if (rec && rec.wt && rec.body && rec.body.isConnected) {
        const el = rec.body;
        const atBottom = Boolean(rec.wt._pinnedToBottom) || (el.scrollHeight - el.scrollTop - el.clientHeight < 5);
        savedScroll.set(id, { scrollTop: el.scrollTop, atBottom });
      }
    }

    let rootEl;
    if (zoomed) {
      rootEl = buildPaneEl(state.activeSessionId, blockMap.get(state.zoomedBlockId));
    } else {
      rootEl = buildLayoutEl(state.activeSessionId, tiled.layout, blockMap, new Set());
    }

    teardownUnusedPanes(visibleIds);
    wsEl.replaceChildren(rootEl);
    state.lastLayoutKey = nextLayoutKey;

    for (const [id, sc] of savedScroll) {
      const rec = state.panes.get(id);
      if (!rec || !rec.wt || !rec.body || !rec.body.isConnected) continue;
      if (sc.atBottom) {
        rec.wt._shouldScrollToBottom = true;
        rec.body.scrollTop = rec.body.scrollHeight;
      } else {
        rec.wt._shouldScrollToBottom = false;
        rec.body.scrollTop = sc.scrollTop;
      }
      if (typeof rec.wt._isScrolledToBottom === 'function') rec.wt._isScrolledToBottom();
      if (typeof rec.wt._scheduleRender === 'function') rec.wt._scheduleRender();
    }

    for (const id of visibleIds) {
      ensurePaneMounted(state.activeSessionId, id);
    }
    focusActiveTerminal();
  }

  function makeEmpty(text) {
    const d = document.createElement('div');
    d.id = 'empty-state';
    d.className = 'empty';
    d.textContent = text || '세션을 선택하거나 새 세션을 만드세요.';
    return d;
  }

  function buildLayoutEl(sessionId, node, blockMap, visibleIds) {
    if (node.block_id) {
      visibleIds.add(node.block_id);
      const b = blockMap.get(node.block_id) || { block_id: node.block_id, label: 'terminal' };
      return buildPaneEl(sessionId, b);
    }
    const sp = node.split;
    if (!sp) return makeEmpty();

    const dir = sp.direction === 'vertical' ? 'vertical' : 'horizontal';
    const box = document.createElement('div');
    box.className = `split-box ${dir}`;

    const beforeWrap = document.createElement('div');
    beforeWrap.className = 'split-child';
    beforeWrap.style.flex = `${sp.ratio} 1 0%`;
    beforeWrap.appendChild(buildLayoutEl(sessionId, sp.before, blockMap, visibleIds));

    const divider = document.createElement('div');
    divider.className = 'split-divider';

    const afterWrap = document.createElement('div');
    afterWrap.className = 'split-child';
    afterWrap.style.flex = `${1 - sp.ratio} 1 0%`;
    afterWrap.appendChild(buildLayoutEl(sessionId, sp.after, blockMap, visibleIds));

    divider.onpointerdown = e => {
      e.preventDefault();
      divider.setPointerCapture(e.pointerId);
      const rect = box.getBoundingClientRect();
      let ratio = sp.ratio;
      const onMove = mv => {
        const raw = dir === 'horizontal'
          ? (mv.clientX - rect.left) / rect.width
          : (mv.clientY - rect.top) / rect.height;
        ratio = Math.max(0.1, Math.min(0.9, raw));
        beforeWrap.style.flex = `${ratio} 1 0%`;
        afterWrap.style.flex = `${1 - ratio} 1 0%`;
      };
      const onUp = () => {
        divider.removeEventListener('pointermove', onMove);
        divider.removeEventListener('pointerup', onUp);
        const beforeId = leftmostBlock(sp.before);
        const afterId = leftmostBlock(sp.after);
        if (beforeId && afterId) {
          rpc('session.resize_pane', {
            session_id: sessionId,
            before_block_id: beforeId,
            after_block_id: afterId,
            direction: dir,
            ratio,
          }).catch(() => {});
        }
      };
      divider.addEventListener('pointermove', onMove);
      divider.addEventListener('pointerup', onUp);
    };

    box.append(beforeWrap, divider, afterWrap);
    return box;
  }

  function buildPaneEl(sessionId, block) {
    const bid = block.block_id;
    let rec = state.panes.get(bid);
    if (!rec) {
      const el = document.createElement('div');
      el.className = 'pane';
      el.dataset.blockId = bid;

      const head = document.createElement('div');
      head.className = 'pane-head';
      head.draggable = true;
      head.title = '드래그하여 패인 이동 / 붙이기 / 위치 바꾸기';

      const dot = document.createElement('span');
      dot.className = 'dot idle';
      const labelEl = document.createElement('span');
      labelEl.className = 'pane-label';
      labelEl.ondblclick = async e => {
        e.stopPropagation();
        const cur = rec.label || '';
        const next = prompt('패인 라벨:', cur);
        if (next === null) return;
        const trimmed = next.trim();
        if (!trimmed || trimmed === cur) return;
        try {
          await rpc('session.set_block_label', {
            session_id: rec.sessionId,
            block_id: rec.blockId,
            label: trimmed,
          });
          await refreshView(rec.sessionId);
        } catch (err) {
          showToast(`라벨 변경 실패: ${err.message || err}`);
        }
      };
      const flavorEl = document.createElement('span');
      flavorEl.className = 'pane-flavor';
      flavorEl.hidden = true;
      const title = document.createElement('span');
      title.className = 'pane-title';
      title.hidden = true;
      const status = document.createElement('span');
      status.className = 'pane-status';
      status.hidden = true;
      const sp = document.createElement('span');
      sp.className = 'spacer';

      const mkBtn = (txt, tip, fn) => {
        const b = document.createElement('button');
        b.className = 'mini-btn';
        b.textContent = txt;
        b.title = tip;
        b.onclick = e => { e.stopPropagation(); fn(); };
        return b;
      };

      const btnSplitR = mkBtn('◫', '오른쪽 분할 (Alt+D)', () => splitBlock(bid, 'right'));
      const btnSplitD = mkBtn('⬓', '아래 분할 (Alt+Shift+D)', () => splitBlock(bid, 'below'));
      const btnZoom = mkBtn('⤢', '줌 토글 (Alt+Z)', () => toggleZoom(bid));
      const btnClose = mkBtn('×', '패인 닫기 (Alt+W)', () => closeBlock(bid));

      head.append(dot, labelEl, flavorEl, title, status, sp, btnSplitR, btnSplitD, btnZoom, btnClose);

      const body = document.createElement('div');
      body.className = 'pane-body';

      el.append(head, body);
      el.onmousedown = e => {
        if (e.button === 2 && getPaneSelectionText(rec)) return;
        focusBlock(bid);
      };
      body.addEventListener('contextmenu', e => {
        e.preventDefault();
        const tracking = Boolean(
          rec.wt && rec.wt.bridge &&
          typeof rec.wt.bridge.mouseTracking === 'function' &&
          rec.wt.bridge.mouseTracking() !== 0
        );
        if (tracking && !e.shiftKey) {
          hideContextMenu();
          return;
        }
        openContextMenu(rec, e.clientX, e.clientY);
      });

      let dragDepth = 0;
      const isFileDrag = e => {
        if (draggingWindowId || draggingBlockId || draggingSessionId) return false;
        const dt = e.dataTransfer;
        return Boolean(dt && dt.types && Array.from(dt.types).includes('Files'));
      };

      head.addEventListener('dragstart', e => {
        if (e.target && e.target.closest && e.target.closest('button')) {
          e.preventDefault();
          return;
        }
        draggingBlockId = bid;
        el.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('application/x-rex-block', bid);
        }
      });
      head.addEventListener('dragend', () => {
        draggingBlockId = null;
        el.classList.remove('dragging');
        clearPaneDropIndicators();
      });
      el.addEventListener('dragover', e => {
        if (!draggingBlockId || draggingBlockId === bid) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        const zone = computePaneDropZone(el.getBoundingClientRect(), e.clientX, e.clientY);
        clearPaneDropIndicators();
        showPaneDropIndicator(el, zone);
      });
      el.addEventListener('dragleave', e => {
        if (!draggingBlockId || draggingBlockId === bid) return;
        if (e.relatedTarget && el.contains(e.relatedTarget)) return;
        const ind = el.querySelector('.pane-drop-indicator');
        if (ind) ind.remove();
      });
      el.addEventListener('drop', e => {
        if (!draggingBlockId || draggingBlockId === bid) return;
        e.preventDefault();
        const srcId = draggingBlockId;
        const zone = computePaneDropZone(el.getBoundingClientRect(), e.clientX, e.clientY);
        draggingBlockId = null;
        const srcPane = state.panes.get(srcId);
        if (srcPane && srcPane.el) srcPane.el.classList.remove('dragging');
        clearPaneDropIndicators();
        moveOrSwapBlock(srcId, bid, zone);
      });
      body.addEventListener('dragenter', e => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        dragDepth++;
        body.classList.add('drop-active');
      });
      body.addEventListener('dragover', e => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      });
      body.addEventListener('dragleave', e => {
        if (!isFileDrag(e)) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) body.classList.remove('drop-active');
      });
      body.addEventListener('drop', e => {
        if (!isFileDrag(e)) return;
        e.preventDefault();
        dragDepth = 0;
        body.classList.remove('drop-active');
        const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
        if (files.length > 0) {
          uploadFilesToPane(rec, files);
        }
      });

      rec = {
        blockId: bid,
        sessionId,
        label: block.label || 'terminal',
        flavor: block.flavor || block.type || TERMINAL_FLAVOR,
        el,
        dot,
        labelEl,
        flavorEl,
        title,
        status,
        body,
        wt: null,
        writing: 0,
        ro: null,
        mounted: false,
        fallback: false,
        useBlockEventInput: false,
        lastCols: 0,
        lastRows: 0,
      };
      state.panes.set(bid, rec);
    }

    rec.sessionId = sessionId;
    rec.label = block.label || rec.label;
    if (block.flavor || block.type) rec.flavor = block.flavor || block.type;
    rec.el.classList.toggle('focused', bid === state.focusedBlockId);
    updatePaneHeader(bid);
    return rec.el;
  }

  function updatePaneHeader(blockId) {
    const rec = state.panes.get(blockId);
    if (!rec) return;
    const label = rec.label || 'shell';
    rec.labelEl.textContent = label;
    rec.labelEl.title = `${label} (더블클릭하여 라벨 변경)`;
    if (rec.flavorEl) {
      if (rec.flavor && rec.flavor !== TERMINAL_FLAVOR) {
        rec.flavorEl.textContent = shortFlavorName(rec.flavor);
        rec.flavorEl.title = rec.flavor;
        rec.flavorEl.hidden = false;
      } else {
        rec.flavorEl.textContent = '';
        rec.flavorEl.hidden = true;
      }
    }
    const t = (state.blockTitles.get(blockId) || '').trim();
    if (t && t !== label) {
      rec.title.textContent = t;
      rec.title.title = t;
      rec.title.hidden = false;
    } else {
      rec.title.textContent = '';
      rec.title.title = '';
      rec.title.hidden = true;
    }
    const st = state.blockStatus.get(blockId);
    if (st && st.state && st.state !== 'idle') {
      rec.dot.className = 'dot ' + st.state;
      rec.status.hidden = false;
      rec.status.className = 'pane-status ' + st.state;
      rec.status.textContent = st.msg ? `${st.state}: ${st.msg}` : st.state;
      rec.status.title = st.msg || st.state;
    } else {
      rec.dot.className = 'dot idle';
      rec.status.hidden = true;
    }
  }

  async function ensurePaneMounted(sessionId, blockId) {
    const rec = state.panes.get(blockId);
    if (!rec || rec.mounted) return;
    rec.mounted = true;

    const core = await createGhosttyCore();
    if (state.panes.get(blockId) !== rec) {
      if (core && core.dispose) try { core.dispose(); } catch {}
      return;
    }
    const { WTerm } = window.RexWterm;
    const wt = new WTerm(rec.body, {
      core,
      cols: 80,
      rows: 24,
      autoResize: false,
      cursorBlink: true,
      scrollbackLines: 10000,
      onData: d => {
        if (rec.writing > 0) return;
        acknowledgeBlockStatus(blockId);
        if (rec.useBlockEventInput) {
          rpc('block.event', {
            session_id: rec.sessionId,
            block_id: blockId,
            name: 'input',
            payload: { data: d },
          }).catch(() => {
            rpc('client.key', {
              session_id: rec.sessionId,
              block_id: blockId,
              key: d,
            }).catch(() => {});
          });
        } else {
          sendWS({ t: 'write', session_id: rec.sessionId, block_id: blockId, data: d });
        }
      },
      onBinary: () => {},
      onClipboardWrite: text => {
        if (typeof text === 'string' && text.length > 0) {
          copyTextToClipboard(text, { dedupe: true });
        }
      },
    });
    await wt.init();
    if (state.panes.get(blockId) !== rec) {
      try { wt.destroy(); } catch {}
      if (core && core.dispose) try { core.dispose(); } catch {}
      return;
    }

    if (wt.bridge && typeof wt.bridge.getResponse === 'function') {
      const orig = wt.bridge.getResponse.bind(wt.bridge);
      wt.bridge.getResponse = () => {
        while (orig() !== null) {}
        return null;
      };
    }

    if (wt.input && wt.input.textarea && typeof wt.input.syncInputPosition === 'function') {
      const origSync = wt.input.syncInputPosition.bind(wt.input);
      wt.input.syncInputPosition = () => {
        origSync();
        const ta = wt.input.textarea;
        if (!ta || !wt.bridge) return;
        const top = parseFloat(ta.style.top) || 0;
        const rh = wt._rowHeight || 18;
        const maxTop = Math.max(0, wt.bridge.getScrollbackCount() + wt.rows - 1) * rh + 8;
        if (top > maxTop) {
          wt.input.positionTextarea();
        }
      };
    }

    rec.core = core;
    rec.wt = wt;

    let resizeTimer = null;
    const fitPane = () => {
      if (!rec.wt || !rec.body.isConnected) return;
      const rect = rec.body.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) return;
      let cw = 8.4, ch = 18;
      try {
        const m = rec.wt._measureCharSize && rec.wt._measureCharSize();
        if (m && m.charWidth > 0 && m.rowHeight > 0) {
          cw = m.charWidth;
          ch = m.rowHeight;
        }
      } catch {}
      const cols = Math.max(20, Math.floor((rect.width - 8) / cw));
      const rows = Math.max(5, Math.floor((rect.height - 8) / ch));
      const cellW = Math.max(1, Math.round(cw));
      const cellH = Math.max(1, Math.round(ch));
      if (cols === rec.lastCols && rows === rec.lastRows && cellW === rec.lastCellW && cellH === rec.lastCellH) return;
      const sizeChanged = cols !== rec.lastCols || rows !== rec.lastRows;
      rec.lastCols = cols;
      rec.lastRows = rows;
      rec.lastCellW = cellW;
      rec.lastCellH = cellH;
      if (sizeChanged) {
        try { rec.wt.resize(cols, rows); } catch {}
      }
      blockMethod(rec.sessionId, blockId, 'resize', {
        columns: cols,
        rows: rows,
        cell_width_px: cellW,
        cell_height_px: cellH,
      }).catch(() => {});
    };

    rec.ro = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(fitPane, 80);
    });
    rec.ro.observe(rec.body);
    setTimeout(fitPane, 50);

    sendWS({ t: 'open_stream', session_id: sessionId, block_id: blockId });
  }

  function renderBlockFallback(blockId, errMsg) {
    const rec = state.panes.get(blockId);
    if (!rec) return;
    rec.fallback = true;
    if (rec.ro) {
      rec.ro.disconnect();
      rec.ro = null;
    }
    if (rec.wt && rec.wt.destroy) {
      try { rec.wt.destroy(); } catch {}
      rec.wt = null;
    }
    if (rec.core && rec.core.dispose) {
      try { rec.core.dispose(); } catch {}
      rec.core = null;
    }

    const meta = state.flavorMeta.get(rec.flavor);
    const methods = meta ? Array.from(meta.methods) : [];

    const wrap = document.createElement('div');
    wrap.className = 'block-fallback';

    const head = document.createElement('div');
    head.className = 'block-fallback-head';
    const hTitle = document.createElement('div');
    hTitle.className = 'block-fallback-title';
    hTitle.textContent = (meta && meta.title) || rec.label || shortFlavorName(rec.flavor);
    const hMeta = document.createElement('div');
    hMeta.className = 'block-fallback-meta';
    hMeta.textContent = `${rec.flavor} · ${rec.blockId}`;
    const hDesc = document.createElement('div');
    hDesc.className = 'block-fallback-desc';
    hDesc.textContent = (meta && meta.description) || `터미널 스트림이 없는 블록입니다 (${errMsg}). 아래에서 블록 메서드를 직접 호출할 수 있습니다.`;
    head.append(hTitle, hMeta, hDesc);
    wrap.appendChild(head);

    const out = document.createElement('pre');
    out.className = 'block-fallback-out';
    out.textContent = '메서드를 선택하거나 직접 입력해 실행하세요.';

    const runMethod = async (methodName, rawArgs) => {
      let args = {};
      if (rawArgs && rawArgs.trim()) {
        try {
          args = JSON.parse(rawArgs);
        } catch (err) {
          out.textContent = `JSON 파싱 오류: ${err.message}`;
          return;
        }
      }
      out.textContent = `호출 중: ${methodName}...`;
      try {
        const res = await blockMethod(rec.sessionId, rec.blockId, methodName, args);
        out.textContent = JSON.stringify(res, null, 2);
      } catch (err) {
        out.textContent = `오류: ${err.message || err}`;
      }
    };

    const argsInput = document.createElement('textarea');
    argsInput.className = 'palette-opts';
    argsInput.rows = 2;
    argsInput.placeholder = '메서드 인자 JSON (예: {"path": "."})';
    argsInput.spellcheck = false;

    if (methods.length > 0) {
      const list = document.createElement('div');
      list.className = 'block-method-list';
      for (const m of methods) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-secondary';
        btn.textContent = m;
        btn.onclick = () => runMethod(m, argsInput.value);
        list.appendChild(btn);
      }
      wrap.appendChild(list);
    }

    const customRow = document.createElement('div');
    customRow.className = 'palette-controls';
    const customMethod = document.createElement('input');
    customMethod.type = 'text';
    customMethod.className = 'palette-input';
    customMethod.style.marginBottom = '0';
    customMethod.placeholder = '메서드 이름 직접 입력...';
    customMethod.spellcheck = false;
    const customBtn = document.createElement('button');
    customBtn.type = 'button';
    customBtn.className = 'btn-primary';
    customBtn.textContent = '실행';
    customBtn.onclick = () => {
      const name = customMethod.value.trim();
      if (name) runMethod(name, argsInput.value);
    };
    customRow.append(customMethod, customBtn);

    wrap.append(argsInput, customRow, out);
    rec.body.replaceChildren(wrap);
  }

  function makeBatchId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return `batch-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async function uploadFilesToPane(rec, files) {
    if (!rec || !files || files.length === 0) return;
    const list = Array.from(files);
    const isBatch = list.length > 1;
    const batchId = isBatch ? makeBatchId() : '';
    showToast(`파일 업로드 중... (${list.length}개)`, { durationMs: 30000 });

    try {
      await Promise.all(list.map(async (file, idx) => {
        const qs = new URLSearchParams({
          session_id: rec.sessionId,
          block_id: rec.blockId,
          name: file.name || `upload-${idx + 1}`,
          size: String(file.size),
        });
        if (state.clientId) qs.set('client_id', state.clientId);
        if (state.host && state.host !== 'local') qs.set('host', state.host);
        if (isBatch) {
          qs.set('batch', batchId);
          qs.set('index', String(idx));
          qs.set('count', String(list.length));
        }
        const resp = await fetch(`${appPath('api/upload')}?${qs.toString()}`, {
          method: 'POST',
          credentials: 'same-origin',
          body: file,
        });
        if (!resp.ok) {
          let msg = `HTTP ${resp.status}`;
          try {
            const j = await resp.json();
            if (j && j.error) msg = j.error;
          } catch {}
          throw new Error(`${file.name}: ${msg}`);
        }
      }));
      showToast(
        list.length === 1
          ? `업로드 완료: ${list[0].name}`
          : `업로드 완료 (${list.length}개 파일)`,
        { durationMs: 2500 }
      );
      focusActiveTerminal();
    } catch (err) {
      showToast(`업로드 실패: ${err.message || err}`, { durationMs: 4500 });
    }
  }

  function parseFilenameFromDisposition(header, fallbackPath) {
    if (header) {
      const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(header);
      if (utf8Match) {
        try { return decodeURIComponent(utf8Match[1]); } catch {}
      }
      const plainMatch = /filename="([^"]+)"/i.exec(header) || /filename=([^;\s]+)/i.exec(header);
      if (plainMatch) return plainMatch[1];
    }
    const clean = (fallbackPath || 'download').replace(/\/+$/, '');
    const idx = clean.lastIndexOf('/');
    return idx >= 0 ? clean.slice(idx + 1) : clean;
  }

  async function downloadFileFromPane(target, filePath) {
    if (!target || !filePath) return;
    const qs = new URLSearchParams({
      session_id: target.sessionId,
      block_id: target.blockId,
      path: filePath,
    });
    if (state.clientId) qs.set('client_id', state.clientId);
    if (state.host && state.host !== 'local') qs.set('host', state.host);
    showToast(`다운로드 중: ${filePath}`, { durationMs: 30000 });
    try {
      const resp = await fetch(`${appPath('api/download')}?${qs.toString()}`, {
        method: 'GET',
        credentials: 'same-origin',
      });
      if (!resp.ok) {
        const txt = (await resp.text()).trim();
        throw new Error(txt || `HTTP ${resp.status}`);
      }
      const blob = await resp.blob();
      const filename = parseFilenameFromDisposition(resp.headers.get('Content-Disposition'), filePath);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast(`다운로드 완료: ${filename}`, { durationMs: 2500 });
    } catch (err) {
      showToast(`다운로드 실패: ${err.message || err}`, { durationMs: 4500 });
    }
  }

  function openDownloadDialog(rec) {
    state.pendingDownloadTarget = { sessionId: rec.sessionId, blockId: rec.blockId };
    $('download-path').value = '';
    $('download-dialog').showModal();
    $('download-path').focus();
  }

  function closeDownloadDialog() {
    const dlg = $('download-dialog');
    if (dlg && dlg.open) dlg.close();
    state.pendingDownloadTarget = null;
  }

  $('btn-download-close').onclick = closeDownloadDialog;
  $('btn-download-cancel').onclick = closeDownloadDialog;
  $('download-form').onsubmit = async e => {
    e.preventDefault();
    const filePath = $('download-path').value.trim();
    const target = state.pendingDownloadTarget;
    closeDownloadDialog();
    if (target && filePath) {
      await downloadFileFromPane(target, filePath);
    }
  };

  $('file-upload-input').onchange = e => {
    const files = e.target.files;
    const target = state.pendingUploadTarget;
    state.pendingUploadTarget = null;
    if (target && files && files.length > 0) {
      uploadFilesToPane(target, files);
    }
  };

  // --- Block & Action Palette ---
  function getPaletteGroups() {
    const q = ($('palette-search').value || '').trim().toLowerCase();
    if (state.paletteMode === 'blocks') {
      const primary = [];
      const backend = [];
      if (state.flavorMeta.size > 0) {
        for (const meta of state.flavorMeta.values()) {
          const isBackend = isBackendFlavor(meta.flavor);
          const item = {
            kind: 'block',
            id: meta.flavor,
            title: meta.title || shortFlavorName(meta.flavor),
            subtitle: meta.description || meta.flavor,
            detail: meta.flavor,
            icon: meta.flavor === TERMINAL_FLAVOR ? '⌨' : (isBackend ? '⚙' : '▣'),
            backend: isBackend,
          };
          if (isBackend) backend.push(item);
          else primary.push(item);
        }
      } else {
        primary.push({
          kind: 'block',
          id: TERMINAL_FLAVOR,
          title: 'shell',
          subtitle: '기본 터미널 셸 블록',
          detail: TERMINAL_FLAVOR,
          icon: '⌨',
          backend: false,
        });
      }
      const sortFn = (a, b) => {
        if (a.id === TERMINAL_FLAVOR) return -1;
        if (b.id === TERMINAL_FLAVOR) return 1;
        return a.title.localeCompare(b.title);
      };
      primary.sort(sortFn);
      backend.sort(sortFn);
      if (!q) return { primary, backend, q };
      const match = it =>
        it.title.toLowerCase().includes(q) ||
        it.subtitle.toLowerCase().includes(q) ||
        it.detail.toLowerCase().includes(q);
      return { primary: primary.filter(match), backend: backend.filter(match), q };
    }

    const seen = new Set();
    const items = [];
    for (const b of state.keymapBindings) {
      if (!b || typeof b !== 'object') continue;
      const action = b.action || b.name || b.id;
      if (!action || seen.has(action)) continue;
      seen.add(action);
      items.push({
        kind: 'action',
        id: action,
        title: b.title || action,
        subtitle: b.description || (b.when ? `scope: ${b.when}` : ''),
        detail: b.key || b.keys || '',
        icon: '⚡',
        backend: false,
      });
    }
    const filtered = !q ? items : items.filter(it =>
      it.title.toLowerCase().includes(q) ||
      it.subtitle.toLowerCase().includes(q) ||
      it.id.toLowerCase().includes(q) ||
      it.detail.toLowerCase().includes(q)
    );
    return { primary: filtered, backend: [], q };
  }

  function getPaletteItems() {
    const { primary, backend, q } = getPaletteGroups();
    const showBackend = state.paletteBackendOpen || (primary.length === 0 && q.length > 0);
    return showBackend ? primary.concat(backend) : primary;
  }

  function renderPaletteList() {
    const listEl = $('palette-list');
    const { primary, backend, q } = getPaletteGroups();
    const showBackend = state.paletteBackendOpen || (primary.length === 0 && q.length > 0);
    const selectable = showBackend ? primary.concat(backend) : primary;
    if (state.paletteSelectedIdx >= selectable.length) {
      state.paletteSelectedIdx = Math.max(0, selectable.length - 1);
    }
    listEl.replaceChildren();

    if (primary.length === 0 && backend.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'palette-empty';
      empty.textContent = state.paletteMode === 'blocks'
        ? '일치하는 블록이 없습니다.'
        : '등록된 액션이 없거나 검색 결과가 없습니다.';
      listEl.appendChild(empty);
      return;
    }

    const renderBtn = (it, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'palette-item' + (idx === state.paletteSelectedIdx ? ' selected' : '');
      const ico = document.createElement('span');
      ico.className = 'palette-item-icon';
      ico.textContent = it.icon || '•';
      const main = document.createElement('span');
      main.className = 'palette-item-main';
      const t = document.createElement('span');
      t.className = 'palette-item-title';
      t.textContent = it.title;
      main.appendChild(t);
      if (it.subtitle) {
        const sub = document.createElement('span');
        sub.className = 'palette-item-sub';
        sub.textContent = it.subtitle;
        main.appendChild(sub);
      }
      btn.append(ico, main);
      if (it.detail) {
        const det = document.createElement('span');
        det.className = 'palette-item-detail';
        det.textContent = it.detail;
        btn.appendChild(det);
      }
      btn.onmouseenter = () => {
        state.paletteSelectedIdx = idx;
        for (const el of listEl.querySelectorAll('.palette-item')) el.classList.remove('selected');
        btn.classList.add('selected');
      };
      btn.onclick = () => executePaletteItem(it);
      return btn;
    };

    primary.forEach((it, idx) => {
      listEl.appendChild(renderBtn(it, idx));
    });

    if (backend.length > 0) {
      const details = document.createElement('details');
      details.className = 'palette-backend-wrap';
      details.open = showBackend;
      const summary = document.createElement('summary');
      summary.textContent = `백엔드 / 서비스 블록 (${backend.length})`;
      details.appendChild(summary);
      const inner = document.createElement('div');
      inner.className = 'palette-backend-list';
      backend.forEach((it, bIdx) => {
        inner.appendChild(renderBtn(it, primary.length + bIdx));
      });
      details.appendChild(inner);
      details.ontoggle = () => {
        state.paletteBackendOpen = details.open;
      };
      listEl.appendChild(details);
    }
  }

  function setPaletteMode(mode) {
    state.paletteMode = mode;
    state.paletteSelectedIdx = 0;
    $('palette-tab-blocks').classList.toggle('active', mode === 'blocks');
    $('palette-tab-actions').classList.toggle('active', mode === 'actions');
    $('palette-placement').hidden = mode !== 'blocks';
    $('palette-opts-wrap').hidden = mode !== 'blocks';
    $('palette-search').placeholder = mode === 'blocks' ? '블록 검색 (flavor / 이름)...' : '액션 검색...';
    renderPaletteList();
    $('palette-search').focus();
  }

  async function openBlockFlavor(flavor, placement, rawOptions) {
    if (!state.activeSessionId) {
      showToast('먼저 세션을 선택하거나 만들어 주세요.');
      return;
    }
    let options = null;
    if (rawOptions && rawOptions.trim()) {
      try {
        options = JSON.parse(rawOptions);
      } catch (err) {
        showToast(`옵션 JSON 오류: ${err.message}`, { durationMs: 3500 });
        return;
      }
    }
    const block = { flavor };
    if (options && typeof options === 'object' && Object.keys(options).length > 0) {
      block.options = options;
    } else if (flavor === TERMINAL_FLAVOR) {
      const cwd = await resolveBlockCwd(state.activeSessionId, state.focusedBlockId);
      if (cwd) block.options = { cwd };
    }

    try {
      if (placement === 'tab' || !state.focusedBlockId) {
        const res = await rpc('session.new_window', {
          session_id: state.activeSessionId,
          focus: true,
          layout: { block },
        });
        if (res && res.window_id) state.activeWindowId = res.window_id;
      } else {
        await rpc('session.new_split', {
          session_id: state.activeSessionId,
          anchor_id: state.focusedBlockId,
          direction: placement === 'below' ? 'vertical' : 'horizontal',
          side: 'after',
          ratio: 0.5,
          focus: true,
          layout: { block },
        });
      }
      await refreshView(state.activeSessionId);
    } catch (err) {
      showToast(`블록 열기 실패: ${err.message || err}`, { durationMs: 3500 });
    }
  }

  async function runRexAction(actionName) {
    const payload = { action: actionName };
    if (state.activeSessionId) payload.session_id = state.activeSessionId;
    if (state.activeWindowId) payload.window_id = state.activeWindowId;
    if (state.focusedBlockId) payload.block_id = state.focusedBlockId;
    try {
      await rpc('client.action', payload);
    } catch (err) {
      showToast(`액션 실행 실패: ${err.message || err}`, { durationMs: 3500 });
    }
  }

  async function executePaletteItem(it) {
    if (!it) return;
    closePaletteDialog();
    if (it.kind === 'block') {
      await openBlockFlavor(it.id, $('palette-placement').value, $('palette-opts').value);
    } else {
      await runRexAction(it.id);
    }
  }

  function openPaletteDialog() {
    refreshBlockCreators();
    refreshKeymap();
    $('palette-search').value = '';
    state.paletteSelectedIdx = 0;
    state.paletteBackendOpen = false;
    setPaletteMode(state.paletteMode);
    $('palette-dialog').showModal();
    $('palette-search').focus();
  }

  function closePaletteDialog() {
    const dlg = $('palette-dialog');
    if (dlg && dlg.open) dlg.close();
    focusActiveTerminal();
  }

  $('btn-palette').onclick = openPaletteDialog;
  $('btn-palette-close').onclick = closePaletteDialog;
  $('palette-tab-blocks').onclick = () => setPaletteMode('blocks');
  $('palette-tab-actions').onclick = () => setPaletteMode('actions');
  $('palette-search').oninput = () => {
    state.paletteSelectedIdx = 0;
    renderPaletteList();
  };
  $('palette-search').onkeydown = e => {
    const items = getPaletteItems();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (items.length) {
        state.paletteSelectedIdx = (state.paletteSelectedIdx + 1) % items.length;
        renderPaletteList();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length) {
        state.paletteSelectedIdx = (state.paletteSelectedIdx - 1 + items.length) % items.length;
        renderPaletteList();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (items[state.paletteSelectedIdx]) {
        executePaletteItem(items[state.paletteSelectedIdx]);
      }
    }
  };

  // --- Custom UI (rex.ui.input / rex.ui.pick) ---
  function getFilteredPromptItems(ap) {
    const items = (ap && ap.prompt && Array.isArray(ap.prompt.items)) ? ap.prompt.items : [];
    const q = ($('prompt-input').value || '').trim().toLowerCase();
    if (!q) return items;
    return items.filter(it => {
      const hay = [it.title, it.subtitle, it.detail, it.id].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function renderPromptList() {
    const ap = state.activePrompt;
    const listEl = $('prompt-list');
    if (!ap || !ap.prompt || ap.prompt.kind !== 'pick') {
      listEl.hidden = true;
      return;
    }
    listEl.hidden = false;
    const items = getFilteredPromptItems(ap);
    if (ap.activeIndex >= items.length) ap.activeIndex = Math.max(0, items.length - 1);
    listEl.replaceChildren();

    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'palette-empty';
      empty.textContent = ap.prompt.allow_other
        ? 'Enter를 눌러 입력한 값을 그대로 사용합니다.'
        : '일치하는 항목이 없습니다.';
      listEl.appendChild(empty);
      return;
    }

    items.forEach((it, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const checked = ap.selectedIds.has(it.id);
      btn.className = 'palette-item' + (idx === ap.activeIndex ? ' selected' : '');

      const ico = document.createElement('span');
      ico.className = 'palette-item-icon';
      if (ap.prompt.multiple) {
        ico.textContent = checked ? '☑' : '☐';
      } else {
        ico.textContent = (it.icon && PROMPT_ICONS[it.icon]) || '•';
      }
      const main = document.createElement('span');
      main.className = 'palette-item-main';
      const t = document.createElement('span');
      t.className = 'palette-item-title';
      t.textContent = it.title || it.id;
      main.appendChild(t);
      if (it.subtitle) {
        const sub = document.createElement('span');
        sub.className = 'palette-item-sub';
        sub.textContent = it.subtitle;
        main.appendChild(sub);
      }
      btn.append(ico, main);
      if (it.detail) {
        const det = document.createElement('span');
        det.className = 'palette-item-detail';
        det.textContent = it.detail;
        btn.appendChild(det);
      }
      btn.onmouseenter = () => {
        ap.activeIndex = idx;
        for (const el of listEl.children) el.classList.remove('selected');
        btn.classList.add('selected');
      };
      btn.onclick = () => {
        if (ap.prompt.multiple) {
          if (ap.selectedIds.has(it.id)) ap.selectedIds.delete(it.id);
          else ap.selectedIds.add(it.id);
          renderPromptList();
          $('prompt-input').focus();
        } else {
          replyClientPrompt({ ids: [it.id] });
        }
      };
      listEl.appendChild(btn);
    });
  }

  function replyClientPrompt(resultObj) {
    const ap = state.activePrompt;
    if (!ap || ap.replied) return;
    ap.replied = true;
    clearTimeout(ap.timer);
    state.activePrompt = null;
    const dlg = $('prompt-dialog');
    if (dlg && dlg.open) dlg.close();
    rpc('client.reply', {
      call_id: ap.callId,
      result: resultObj,
    }).catch(() => {});
    focusActiveTerminal();
  }

  function closeClientPrompt(callId, sendCancel = true) {
    const ap = state.activePrompt;
    if (!ap) return;
    if (callId && ap.callId !== callId) return;
    if (sendCancel) {
      replyClientPrompt({ cancelled: true });
      return;
    }
    ap.replied = true;
    clearTimeout(ap.timer);
    state.activePrompt = null;
    const dlg = $('prompt-dialog');
    if (dlg && dlg.open) dlg.close();
    focusActiveTerminal();
  }

  function openClientPrompt(data) {
    if (!data || !data.call_id || !data.prompt) return;
    if (state.activePrompt) closeClientPrompt(state.activePrompt.callId, false);

    const prompt = data.prompt;
    const kind = prompt.kind === 'pick' ? 'pick' : 'input';
    const selectedIds = new Set();
    if (kind === 'pick' && Array.isArray(prompt.items)) {
      for (const it of prompt.items) {
        if (it && it.selected && it.id !== undefined) selectedIds.add(it.id);
      }
    }
    const ap = {
      callId: data.call_id,
      action: data.action || '',
      prompt: { ...prompt, kind },
      selectedIds,
      activeIndex: 0,
      replied: false,
      timer: null,
    };
    if (typeof data.timeout_ms === 'number' && data.timeout_ms > 0) {
      ap.timer = setTimeout(() => closeClientPrompt(ap.callId, false), data.timeout_ms);
    }
    state.activePrompt = ap;

    $('prompt-title').textContent = prompt.title || (kind === 'pick' ? '선택' : '입력');
    const badge = $('prompt-badge');
    const badgeParts = [];
    if (ap.action) badgeParts.push(ap.action);
    if (kind === 'pick' && prompt.multiple) badgeParts.push('다중 선택');
    if (badgeParts.length) {
      badge.textContent = badgeParts.join(' · ');
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }

    const inp = $('prompt-input');
    inp.value = kind === 'input' ? (prompt.value || '') : '';
    inp.placeholder = prompt.placeholder || (
      kind === 'pick'
        ? (prompt.allow_other ? '검색 또는 직접 입력...' : '항목 검색...')
        : ''
    );
    $('btn-prompt-confirm').textContent = prompt.confirm || '확인';

    renderPromptList();
    const dlg = $('prompt-dialog');
    if (!dlg.open) dlg.showModal();
    inp.focus();
    if (kind === 'input' && inp.value) inp.select();
  }

  $('btn-prompt-close').onclick = () => closeClientPrompt(null, true);
  $('btn-prompt-cancel').onclick = () => closeClientPrompt(null, true);
  $('prompt-dialog').addEventListener('cancel', e => {
    e.preventDefault();
    closeClientPrompt(null, true);
  });
  $('prompt-input').oninput = () => {
    if (state.activePrompt && state.activePrompt.prompt.kind === 'pick') {
      state.activePrompt.activeIndex = 0;
      renderPromptList();
    }
  };
  $('prompt-input').onkeydown = e => {
    const ap = state.activePrompt;
    if (!ap || ap.prompt.kind !== 'pick') return;
    const items = getFilteredPromptItems(ap);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (items.length) {
        ap.activeIndex = (ap.activeIndex + 1) % items.length;
        renderPromptList();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length) {
        ap.activeIndex = (ap.activeIndex - 1 + items.length) % items.length;
        renderPromptList();
      }
    } else if (e.key === ' ' && ap.prompt.multiple && !$('prompt-input').value.trim()) {
      e.preventDefault();
      const cur = items[ap.activeIndex];
      if (cur) {
        if (ap.selectedIds.has(cur.id)) ap.selectedIds.delete(cur.id);
        else ap.selectedIds.add(cur.id);
        renderPromptList();
      }
    }
  };
  $('prompt-form').onsubmit = e => {
    e.preventDefault();
    const ap = state.activePrompt;
    if (!ap) return;
    const val = $('prompt-input').value;
    if (ap.prompt.kind === 'input') {
      replyClientPrompt({ text: val });
      return;
    }
    const items = getFilteredPromptItems(ap);
    if (ap.prompt.multiple) {
      if (ap.selectedIds.size > 0) {
        replyClientPrompt({ ids: Array.from(ap.selectedIds) });
      } else if (items[ap.activeIndex]) {
        replyClientPrompt({ ids: [items[ap.activeIndex].id] });
      } else if (ap.prompt.allow_other && val.trim()) {
        replyClientPrompt({ text: val.trim() });
      } else {
        replyClientPrompt({ ids: [] });
      }
      return;
    }
    if (items[ap.activeIndex]) {
      replyClientPrompt({ ids: [items[ap.activeIndex].id] });
    } else if (ap.prompt.allow_other && val.trim()) {
      replyClientPrompt({ text: val.trim() });
    }
  };

  function teardownUnusedPanes(keepIds) {
    for (const [id, rec] of state.panes) {
      if (keepIds.has(id)) continue;
      sendWS({ t: 'close_stream', block_id: id });
      if (rec.ro) rec.ro.disconnect();
      if (rec.wt && rec.wt.destroy) {
        try { rec.wt.destroy(); } catch {}
      }
      if (rec.core && rec.core.dispose) {
        try { rec.core.dispose(); } catch {}
      }
      state.panes.delete(id);
    }
  }

  function focusBlock(blockId) {
    state.focusedBlockId = blockId;
    for (const [id, rec] of state.panes) {
      rec.el.classList.toggle('focused', id === blockId);
    }
    acknowledgeBlockStatus(blockId);
    focusActiveTerminal();
    if (state.activeSessionId) {
      rpc('session.focus_block', { session_id: state.activeSessionId, block_id: blockId }).catch(() => {});
      rpc('session.own_block', { session_id: state.activeSessionId, block_ids: [blockId] }).catch(() => {});
    }
  }

  function focusActiveTerminal() {
    const rec = state.panes.get(state.focusedBlockId);
    if (rec && rec.wt && rec.wt.focus) {
      try { rec.wt.focus(); } catch {}
    }
  }

  function makeShellBlock(cwd) {
    const block = { flavor: 'com.superlogical.terminal.shell' };
    const dir = (cwd || '').trim();
    if (dir) block.options = { cwd: dir };
    return block;
  }

  function parsePwdPath(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('file://')) {
      try {
        return decodeURIComponent(new URL(trimmed).pathname);
      } catch {
        return '';
      }
    }
    return trimmed;
  }

  async function resolveBlockCwd(sessionId, blockId) {
    if (!sessionId || !blockId) return '';
    try {
      const res = await blockMethod(sessionId, blockId, 'process', {});
      const cwd = (res && res.foreground && res.foreground.cwd) || (res && res.child && res.child.cwd);
      if (typeof cwd === 'string' && cwd.trim()) return cwd.trim();
    } catch {}
    try {
      const res = await blockMethod(sessionId, blockId, 'pwd', {});
      const pwd = parsePwdPath(res && res.pwd);
      if (pwd) return pwd;
    } catch {}
    return '';
  }

  async function splitBlock(blockId, side) {
    if (!state.activeSessionId) return;
    const direction = (side === 'below' || side === 'above') ? 'vertical' : 'horizontal';
    const pos = (side === 'left' || side === 'above') ? 'before' : 'after';
    const cwd = await resolveBlockCwd(state.activeSessionId, blockId);
    await rpc('session.new_split', {
      session_id: state.activeSessionId,
      anchor_id: blockId,
      direction,
      side: pos,
      ratio: 0.5,
      focus: true,
      layout: { block: makeShellBlock(cwd) },
    });
    await refreshView(state.activeSessionId);
  }

  async function toggleZoom(blockId) {
    if (!state.activeSessionId) return;
    state.zoomedBlockId = state.zoomedBlockId === blockId ? null : blockId;
    rpc('session.zoom_block', {
      session_id: state.activeSessionId,
      window_id: state.activeWindowId,
      block_id: blockId,
      zoom: state.zoomedBlockId !== null,
    }).catch(() => {});
    renderWorkspace();
  }

  async function closeBlock(blockId) {
    if (!state.activeSessionId) return;
    await rpc('block.close', { session_id: state.activeSessionId, block_id: blockId });
    if (state.zoomedBlockId === blockId) state.zoomedBlockId = null;
    await refreshView(state.activeSessionId);
  }

  function openNewSessionDialog(targetHost = null, targetTitle = null) {
    const h = (targetHost || state.host || 'local').trim() || 'local';
    state.newSessionTargetHost = h;
    const titleEl = $('new-session-title');
    if (titleEl) {
      const label = targetTitle || h;
      titleEl.textContent = label && label !== 'local' ? `새 세션 · ${label}` : '새 세션';
    }
    $('new-session-label').value = '';
    $('new-session-cwd').value = '';
    $('new-session-dialog').showModal();
    $('new-session-label').focus();
  }

  function closeNewSessionDialog() {
    const dlg = $('new-session-dialog');
    if (dlg && dlg.open) dlg.close();
    state.newSessionTargetHost = null;
  }

  $('btn-new-session').onclick = () => {
    const activeKey = (state.host || 'local').toLowerCase();
    const cur = state.hosts.find(h => (h.label || '').toLowerCase() === activeKey);
    openNewSessionDialog(state.host || 'local', (cur && cur.display_name) || state.host || 'local');
  };
  $('btn-new-session-close').onclick = closeNewSessionDialog;
  $('btn-new-session-cancel').onclick = closeNewSessionDialog;
  $('new-session-form').onsubmit = async e => {
    e.preventDefault();
    const label = $('new-session-label').value.trim();
    const cwd = $('new-session-cwd').value.trim();
    const targetHost = state.newSessionTargetHost || state.host || 'local';
    closeNewSessionDialog();
    const payload = {
      initial_windows: [{ window_label: 'Terminal', layout: { block: makeShellBlock(cwd) } }],
    };
    if (label) payload.label = label;
    if (targetHost.toLowerCase() !== (state.host || 'local').toLowerCase()) {
      state.pendingNewSession = payload;
      state.collapsedHosts.delete(targetHost.toLowerCase());
      saveCollapsedHosts();
      switchHost(targetHost);
      return;
    }
    const res = await rpc('session.create', payload);
    await refreshSessions();
    if (res && res.session_id) await selectSession(res.session_id);
  };

  $('tabs').addEventListener('mousedown', e => {
    if (e.button === 1) e.preventDefault();
  });

  $('btn-new-tab').onclick = async () => {
    if (!state.activeSessionId) return;
    const cwd = await resolveBlockCwd(state.activeSessionId, state.focusedBlockId);
    const res = await rpc('session.new_window', {
      session_id: state.activeSessionId,
      focus: true,
      layout: { block: makeShellBlock(cwd) },
    });
    if (res && res.window_id) state.activeWindowId = res.window_id;
    await refreshView(state.activeSessionId);
  };

  const SIDEBAR_DEFAULT_W = 232;
  const SIDEBAR_MIN_W = 150;
  const SIDEBAR_MAX_W = 480;
  const SIDEBAR_MINI_SNAP_W = 105;
  const SIDEBAR_HIDE_SNAP_W = 28;

  function clampSidebarWidth(w) {
    const maxW = Math.min(SIDEBAR_MAX_W, Math.max(SIDEBAR_MIN_W, window.innerWidth - 220));
    return Math.round(Math.max(SIDEBAR_MIN_W, Math.min(maxW, w)));
  }

  function applySidebarWidth(w) {
    const cw = clampSidebarWidth(w);
    $('sidebar').style.width = `${cw}px`;
    document.documentElement.style.setProperty('--sb-w', `${cw}px`);
  }

  let sidebarMode = localStorage.getItem('rexweb.sidebarMode');
  if (sidebarMode !== 'expanded' && sidebarMode !== 'mini' && sidebarMode !== 'collapsed') {
    sidebarMode = localStorage.getItem('rexweb.sidebarCollapsed') === '1' ? 'collapsed' : 'expanded';
  }
  let lastOpenSidebarMode = localStorage.getItem('rexweb.sidebarOpenMode');
  if (lastOpenSidebarMode !== 'expanded' && lastOpenSidebarMode !== 'mini') {
    lastOpenSidebarMode = sidebarMode === 'mini' ? 'mini' : 'expanded';
  }

  function makeBellIcon(enabled) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('class', 'notify-icon');
    const p1 = document.createElementNS(ns, 'path');
    p1.setAttribute('d', 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9');
    const p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', 'M13.73 21a2 2 0 0 1-3.46 0');
    svg.append(p1, p2);
    if (!enabled) {
      const slash = document.createElementNS(ns, 'line');
      slash.setAttribute('x1', '3');
      slash.setAttribute('y1', '3');
      slash.setAttribute('x2', '21');
      slash.setAttribute('y2', '21');
      svg.appendChild(slash);
    }
    return svg;
  }

  function syncNotifyUI(modeOverride) {
    const btn = $('btn-notify');
    const mode = modeOverride || sidebarMode;
    btn.classList.toggle('active', state.notifyEnabled);
    if (mode === 'mini') {
      btn.replaceChildren(makeBellIcon(state.notifyEnabled));
      btn.title = state.notifyEnabled ? '브라우저 알림 ON (클릭하여 끄기)' : '브라우저 알림 OFF (클릭하여 켜기)';
    } else {
      btn.textContent = state.notifyEnabled ? '알림 ON' : '알림 OFF';
      btn.title = '브라우저 알림';
    }
  }

  function setSidebarMode(mode) {
    sidebarMode = mode;
    document.documentElement.dataset.sbMode = mode;
    if (mode === 'expanded' || mode === 'mini') {
      lastOpenSidebarMode = mode;
      localStorage.setItem('rexweb.sidebarOpenMode', mode);
    }
    const sb = $('sidebar');
    sb.classList.remove('collapsed', 'mini', 'snap-collapse');
    if (mode === 'collapsed') {
      sb.classList.add('collapsed');
    } else if (mode === 'mini') {
      sb.classList.add('mini');
    } else {
      const savedSbW = Number(localStorage.getItem('rexweb.sidebarWidth'));
      if (Number.isFinite(savedSbW) && savedSbW >= SIDEBAR_MIN_W) {
        applySidebarWidth(savedSbW);
      } else {
        sb.style.width = `${SIDEBAR_DEFAULT_W}px`;
        document.documentElement.style.setProperty('--sb-w', `${SIDEBAR_DEFAULT_W}px`);
      }
    }
    localStorage.setItem('rexweb.sidebarMode', mode);
    localStorage.setItem('rexweb.sidebarCollapsed', mode === 'collapsed' ? '1' : '0');
    syncNotifyUI();
  }

  setSidebarMode(sidebarMode);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => document.documentElement.classList.add('sb-ready'));
  });

  $('btn-toggle-sb').onclick = () => {
    if (sidebarMode === 'collapsed') {
      setSidebarMode(lastOpenSidebarMode);
    } else {
      setSidebarMode('collapsed');
    }
  };

  const sbResizer = $('sidebar-resizer');
  if (sbResizer) {
    sbResizer.onpointerdown = e => {
      if (e.button !== 0 || $('sidebar').classList.contains('collapsed')) return;
      e.preventDefault();
      sbResizer.setPointerCapture(e.pointerId);
      sbResizer.classList.add('dragging');
      const sb = $('sidebar');
      sb.classList.add('resizing');
      let curW = sb.getBoundingClientRect().width;
      let pendingMode = sidebarMode;
      const onMove = mv => {
        const x = mv.clientX;
        const prevPending = pendingMode;
        if (x < SIDEBAR_HIDE_SNAP_W) {
          pendingMode = 'collapsed';
          sb.classList.add('mini', 'snap-collapse');
        } else if (x < SIDEBAR_MINI_SNAP_W) {
          pendingMode = 'mini';
          sb.classList.add('mini');
          sb.classList.remove('snap-collapse');
        } else {
          pendingMode = 'expanded';
          sb.classList.remove('mini', 'snap-collapse');
          curW = clampSidebarWidth(x);
          sb.style.width = `${curW}px`;
        }
        if (pendingMode !== prevPending) {
          syncNotifyUI(pendingMode === 'collapsed' ? 'mini' : pendingMode);
        }
      };
      const finish = () => {
        sbResizer.classList.remove('dragging');
        sb.classList.remove('resizing');
        sbResizer.removeEventListener('pointermove', onMove);
        sbResizer.removeEventListener('pointerup', finish);
        sbResizer.removeEventListener('pointercancel', finish);
        if (pendingMode === 'expanded') {
          localStorage.setItem('rexweb.sidebarWidth', String(Math.round(curW)));
        }
        setSidebarMode(pendingMode);
      };
      sbResizer.addEventListener('pointermove', onMove);
      sbResizer.addEventListener('pointerup', finish);
      sbResizer.addEventListener('pointercancel', finish);
    };
    sbResizer.ondblclick = () => {
      localStorage.removeItem('rexweb.sidebarWidth');
      setSidebarMode('expanded');
    };
  }

  if (localStorage.getItem('rexweb.notifyEnabled') === '1') {
    if ('Notification' in window && Notification.permission === 'granted') {
      state.notifyEnabled = true;
    } else {
      localStorage.setItem('rexweb.notifyEnabled', '0');
    }
  }
  syncNotifyUI();

  $('btn-notify').onclick = async () => {
    if (state.notifyEnabled) {
      state.notifyEnabled = false;
      localStorage.setItem('rexweb.notifyEnabled', '0');
      syncNotifyUI();
      return;
    }
    if (!('Notification' in window)) {
      alert('이 브라우저 환경에서는 데스크톱 알림을 사용할 수 없습니다.');
      return;
    }
    if (Notification.permission === 'default') {
      await Notification.requestPermission();
    }
    if (Notification.permission !== 'granted') {
      alert('브라우저 알림 권한이 허용되지 않았습니다. 사이트 설정에서 알림을 허용해 주세요.');
      state.notifyEnabled = false;
      localStorage.setItem('rexweb.notifyEnabled', '0');
      syncNotifyUI();
      return;
    }
    state.notifyEnabled = true;
    localStorage.setItem('rexweb.notifyEnabled', '1');
    syncNotifyUI();
  };

  $('btn-help').onclick = () => $('help-dialog').showModal();
  $('btn-help-close').onclick = () => $('help-dialog').close();

  $('conn-label').onclick = async () => {
    const cur = localStorage.getItem('rexweb.clientLabel') || state.label || '';
    const next = prompt('클라이언트 이름:', cur);
    if (next === null) return;
    const trimmed = next.trim();
    if (trimmed) localStorage.setItem('rexweb.clientLabel', trimmed);
    else localStorage.removeItem('rexweb.clientLabel');
    state.label = trimmed || 'browser';
    if (state.connected) {
      try {
        await rpc('client.set_label', trimmed ? { label: trimmed } : {});
      } catch {}
      setConnUI(true, state.label);
    }
  };

  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      const menu = $('term-context-menu');
      if (menu && !menu.hidden) {
        e.preventDefault();
        e.stopPropagation();
        hideContextMenu();
        focusActiveTerminal();
        return;
      }
    }
    if (
      $('new-session-dialog').open ||
      $('help-dialog').open ||
      $('palette-dialog').open ||
      $('prompt-dialog').open ||
      $('download-dialog').open
    ) return;

    const code = e.code || '';
    const key = (e.key || '').toLowerCase();

    // Copy: Ctrl+Shift+C or Ctrl+Insert
    const isCopy = (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (code === 'KeyC' || key === 'c')) ||
      (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && code === 'Insert');
    if (isCopy) {
      const rec = state.panes.get(state.focusedBlockId);
      if (rec && rec.body && rec.body.isConnected) {
        e.preventDefault();
        e.stopPropagation();
        const text = getPaneSelectionText(rec);
        if (text) copyTextToClipboard(text);
      }
      return;
    }

    // Paste: Ctrl+Shift+V or Shift+Insert
    const isPaste = (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (code === 'KeyV' || key === 'v')) ||
      (!e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && code === 'Insert');
    if (isPaste) {
      const rec = state.panes.get(state.focusedBlockId);
      if (rec && rec.body && rec.body.isConnected) {
        e.preventDefault();
        e.stopPropagation();
        pasteToPane(rec);
      }
      return;
    }

    // Workspace shortcuts (capture phase + e.code so wterm.js doesn't swallow them and Korean IME still works)
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const digitMatch = /^Digit([1-9])$/.exec(code);
    if (!e.shiftKey && (digitMatch || (key >= '1' && key <= '9'))) {
      const view = state.views.get(state.activeSessionId);
      const wins = (view && view.windows) || [];
      const idx = Number(digitMatch ? digitMatch[1] : key) - 1;
      if (wins[idx]) {
        e.preventDefault();
        e.stopPropagation();
        state.activeWindowId = wins[idx].window_id;
        state.zoomedBlockId = null;
        state.focusedBlockId = wins[idx].focused_block_id || firstBlockInWindow(wins[idx]);
        acknowledgeWindowStatus(wins[idx]);
        rpc('session.focus_window', { session_id: state.activeSessionId, window_id: wins[idx].window_id }).catch(() => {});
        renderTabs();
        renderWorkspace();
        renderPorts();
      }
    } else if (!e.shiftKey && (code === 'KeyT' || key === 't')) {
      e.preventDefault();
      e.stopPropagation();
      $('btn-new-tab').click();
    } else if ((code === 'KeyD' || key === 'd') && state.focusedBlockId) {
      e.preventDefault();
      e.stopPropagation();
      splitBlock(state.focusedBlockId, e.shiftKey ? 'below' : 'right');
    } else if (!e.shiftKey && (code === 'KeyZ' || key === 'z') && state.focusedBlockId) {
      e.preventDefault();
      e.stopPropagation();
      toggleZoom(state.focusedBlockId);
    } else if (!e.shiftKey && (code === 'KeyW' || key === 'w') && state.focusedBlockId) {
      e.preventDefault();
      e.stopPropagation();
      closeBlock(state.focusedBlockId);
    } else if (!e.shiftKey && (code === 'KeyP' || key === 'p')) {
      e.preventDefault();
      e.stopPropagation();
      openPaletteDialog();
    }
  }, true);

  if ($('btn-refresh-hosts')) {
    $('btn-refresh-hosts').onclick = () => loadHosts(true);
  }

  state.collapsedHosts = loadCollapsedHosts();
  state.host = resolveInitialHost();
  updateDocumentTitle();
  renderSidebar();
  loadHosts();
  connectWS();
})();
