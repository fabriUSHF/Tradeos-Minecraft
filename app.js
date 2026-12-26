// Tradeos Minecraft by EventsMC
// Intercambio de archivos P2P (WebRTC con PeerJS). Quien crea la sala es el
// anfitrión: guarda el estado de la sala y reenvía archivos y mensajes.
// Ningún archivo sale del navegador de su dueño hasta que TODOS han enviado.
(() => {
  const $ = (id) => document.getElementById(id);
  const { t } = I18N;
  const PREFIX = 'tradeos-eventsmc-v1-';
  const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const CHUNK = 16 * 1024;
  const MAX_BUFFERED = 2 * 1024 * 1024;
  const REACTIONS = ['👍', '😂', '❤️', '🔥', '😮', '🙏'];
  const EXEC_EXT = ['jar', 'exe', 'bat', 'cmd', 'msi', 'ps1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'scr', 'com', 'dll', 'sh', 'apk', 'lnk', 'reg', 'hta', 'dmg', 'pkg', 'app', 'deb'];

  // ---------- utilidades ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
  const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f<>@]/g, '').trim().slice(0, 24) || t('defaultPlayer');
  const cleanText = (s) => String(s || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 500);
  const cleanFile = (n) => String(n || 'file').replace(/[\/\\\u0000-\u001f]/g, '_').slice(0, 200);
  const extOf = (n) => (String(n).match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
  const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
  let toastTimer;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 4000);
  }
  function avatarColor(id) {
    let h = 0;
    for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) % 360;
    return `hsl(${h} 6% ${26 + (h % 5) * 4}%)`;
  }
  function show(screen) {
    $('home').classList.toggle('hidden', screen !== 'home');
    $('room').classList.toggle('hidden', screen !== 'room');
    if (screen === 'home') renderHistory();
  }
  function peerOptions() {
    // Para pruebas locales: ?peerhost=localhost&peerport=9000&noice=1
    const q = new URLSearchParams(location.search);
    const o = { debug: 0 };
    if (q.get('peerhost')) Object.assign(o, { host: q.get('peerhost'), port: Number(q.get('peerport') || 9000), path: q.get('peerpath') || '/', secure: false });
    if (q.get('noice')) o.config = { iceServers: [] };
    return o;
  }
  async function copyText(text, okMsg) {
    try { await navigator.clipboard.writeText(text); toast(okMsg); }
    catch {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast(okMsg); } catch { toast(text); }
      ta.remove();
    }
  }
  async function sha256(blob) {
    if (!crypto.subtle) return null;
    const buf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Cola de envío por conexión con control de flujo (para archivos grandes).
  class Sender {
    constructor(conn) { this.conn = conn; this.queue = []; this.running = false; }
    push(msg) {
      return new Promise((resolve) => { this.queue.push([msg, resolve]); this.pump(); });
    }
    async pump() {
      if (this.running) return;
      this.running = true;
      while (this.queue.length) {
        const dc = this.conn.dataChannel;
        if (!this.conn.open || !dc) { this.queue.forEach(([, r]) => r()); this.queue = []; break; }
        if (dc.bufferedAmount > MAX_BUFFERED) {
          dc.bufferedAmountLowThreshold = MAX_BUFFERED / 4;
          await new Promise((r) => {
            const done = () => { dc.removeEventListener('bufferedamountlow', done); clearTimeout(tm); r(); };
            const tm = setTimeout(done, 500);
            dc.addEventListener('bufferedamountlow', done);
          });
          continue;
        }
        const [msg, resolve] = this.queue.shift();
        try { this.conn.send(msg); } catch (e) { console.error(e); }
        resolve();
      }
      this.running = false;
    }
  }

  // ---------- sonidos (sin archivos: Web Audio) ----------
  const Sound = {
    ctx: null,
    get on() { return localStorage.getItem('tradeos-sound') !== 'off'; },
    set on(v) { localStorage.setItem('tradeos-sound', v ? 'on' : 'off'); },
    play(kind) {
      if (!this.on) return;
      try {
        this.ctx = this.ctx || new (window.AudioContext || window.webkitAudioContext)();
        const notes = { msg: [[660, 0, .08]], mention: [[740, 0, .09], [988, .1, .12]], join: [[523, 0, .08], [659, .08, .1]],
          success: [[523, 0, .1], [659, .1, .1], [784, .2, .18]], alert: [[784, 0, .12], [587, .14, .16]] }[kind] || [[600, 0, .08]];
        const now = this.ctx.currentTime;
        for (const [f, at, dur] of notes) {
          const o = this.ctx.createOscillator(), g = this.ctx.createGain();
          o.type = 'sine'; o.frequency.value = f;
          g.gain.setValueAtTime(0.0001, now + at);
          g.gain.exponentialRampToValueAtTime(0.12, now + at + 0.015);
          g.gain.exponentialRampToValueAtTime(0.0001, now + at + dur);
          o.connect(g).connect(this.ctx.destination);
          o.start(now + at); o.stop(now + at + dur + 0.02);
        }
      } catch {}
    },
  };
  // Avisos del navegador (solo cuando la pestaña está en segundo plano)
  const Notif = {
    get on() { return localStorage.getItem('tradeos-notif') === 'on' && 'Notification' in window && Notification.permission === 'granted'; },
    show(title, body) {
      if (!this.on || !document.hidden) return;
      try {
        const n = new Notification(title, { body, icon: 'images/favicon.png', tag: 'tradeos-' + (state ? state.code : '') });
        n.onclick = () => { window.focus(); n.close(); };
      } catch {}
    },
  };

  // ---------- estado local ----------
  let peer = null;
  let isHost = false;
  let myId = null;
  let myFile = null;        // File que se enviará (si son varios, un .zip)
  let myFileCount = 1;
  let myHash = null;
  let packing = false;
  let state = null;         // estado de la sala (copia del anfitrión)
  let hostConn = null;      // invitado: conexión con el anfitrión
  let hostSender = null;
  let roomPass = '';        // anfitrión: contraseña de la sala (nunca se reparte)
  const guests = new Map(); // anfitrión: id -> { conn, sender }
  let incoming = {};        // owner -> { name, size, got, chunks }
  let received = {};        // owner -> { name, size, url, blob, hash }
  let sentBytes = 0;
  let sendTotal = 0;
  let historyId = null;
  // Chat
  let chatLog = [];            // anfitrión: historial de la sala
  let chatSeq = 0;
  const typingMap = new Map(); // anfitrión: id -> último aviso de "escribiendo"
  const kickedIds = new Set();
  const chatRate = new Map();
  let chatEntries = [];        // todos: mensajes mostrados (para re-dibujar al cambiar idioma)
  let lastChatEntry = null;
  let unread = 0;

  function resetAll() {
    try { peer && peer.destroy(); } catch {}
    peer = null; isHost = false; myId = null; myFile = null; myFileCount = 1; myHash = null; packing = false; state = null;
    hostConn = null; hostSender = null; roomPass = ''; guests.clear(); historyId = null;
    dropReceived(); incoming = {}; sentBytes = 0; sendTotal = 0; openTrees.clear(); speed = null;
    chatLog = []; chatSeq = 0; typingMap.clear(); kickedIds.clear(); chatRate.clear();
    resetChatUI();
    closeShare();
  }
  function dropReceived() {
    for (const r of Object.values(received)) URL.revokeObjectURL(r.url);
    received = {};
  }

  // Aviso de la sala: se traduce en cada navegador (key + vars).
  function showNotice(key, vars, quiet) {
    if (quiet) return;
    toast(t(key, vars));
    const sound = { n_joined: 'join', n_allSent: 'success', n_traded: 'success', n_returned: 'success', n_reqRet: 'alert', n_sent: 'msg' }[key];
    if (sound) Sound.play(sound);
    if (['n_joined', 'n_sent', 'n_allSent', 'n_traded', 'n_reqRet', 'n_returned'].includes(key)) Notif.show('Tradeos Minecraft', t(key, vars));
  }

  // ======================================================================
  // ANFITRIÓN: lógica de la sala
  // ======================================================================
  function hostBroadcast() {
    for (const { sender } of guests.values()) sender.push({ t: 'state', state });
    render();
  }
  function hostNotice(key, vars, exceptId) {
    for (const [id, { sender }] of guests) sender.push({ t: 'notice', key, vars, quiet: id === exceptId });
    showNotice(key, vars, exceptId === myId);
    hostChat({ kind: 'sys', key, vars });
  }
  const P = (id) => state.participants.find((p) => p.id === id);
  // Tradeo dirigido: a quién llega el archivo de cada uno (null = a todos).
  function recipientsOf(p) {
    const others = state.participants.filter((x) => x.id !== p.id).map((x) => x.id);
    if (!Array.isArray(p.to)) return others;
    const r = p.to.filter((id) => others.includes(id));
    return r.length ? r : others;
  }
  const isFor = (ownerId, id) => { const o = state.participants.find((x) => x.id === ownerId); return !!o && recipientsOf(o).includes(id); };
  const sendersTo = (id) => state.participants.filter((p) => p.id !== id && p.file && recipientsOf(p).includes(id));

  // ---------- Chat (anfitrión) ----------
  const CHAT_HISTORY = 50;
  function hostChat(entry) {
    entry.ts = Date.now();
    entry.k = ++chatSeq;
    if (entry.kind === 'msg') entry.reactions = {};
    chatLog.push(entry);
    if (chatLog.length > 200) chatLog.shift();
    for (const { sender } of guests.values()) sender.push({ t: 'chat', entry });
    addChatEntry(entry);
  }
  function hostSay(fromId, text) {
    const p = P(fromId);
    text = cleanText(text);
    if (!p || !text) return;
    const now = Date.now();
    const recent = (chatRate.get(fromId) || []).filter((x) => now - x < 5000);
    if (recent.length >= 6) {
      if (fromId === myId) toast(t('tooFast'));
      else guests.get(fromId)?.sender.push({ t: 'err', key: 'tooFast' });
      return;
    }
    recent.push(now); chatRate.set(fromId, recent);
    const wasTyping = typingMap.delete(fromId);
    hostChat({ kind: 'msg', from: fromId, name: p.name, text });
    if (wasTyping) hostTypingBroadcast();
  }
  function hostReact(fromId, k, emoji) {
    if (!REACTIONS.includes(emoji)) return;
    const e = chatLog.find((x) => x.k === k && x.kind === 'msg');
    if (!e) return;
    const list = e.reactions[emoji] || [];
    const i = list.indexOf(fromId);
    if (i >= 0) list.splice(i, 1); else list.push(fromId);
    if (list.length) e.reactions[emoji] = list; else delete e.reactions[emoji];
    for (const { sender } of guests.values()) sender.push({ t: 'react', k, reactions: e.reactions });
    applyReactions(k, e.reactions);
  }
  function hostTyping(fromId, on) {
    const had = typingMap.has(fromId);
    if (on) typingMap.set(fromId, Date.now()); else typingMap.delete(fromId);
    if (had !== !!on) hostTypingBroadcast();
  }
  function hostTypingBroadcast() {
    const ids = [...typingMap.keys()];
    for (const { sender } of guests.values()) sender.push({ t: 'typing', ids });
    setTyping(ids);
  }
  setInterval(() => {
    if (!isHost) return;
    let changed = false;
    for (const [id, x] of typingMap) if (Date.now() - x > 6000) { typingMap.delete(id); changed = true; }
    if (changed) hostTypingBroadcast();
  }, 1500);
  function hostKick(id) {
    if (!isHost || !state || state.status !== 'waiting' || id === myId) return;
    const g = guests.get(id);
    if (!g) return;
    kickedIds.add(id);
    g.sender.push({ t: 'kicked' });
    setTimeout(() => { try { g.conn.close(); } catch {} }, 400);
  }

  function hostHandle(fromId, msg) {
    const me = P(fromId);
    if (!me) return;
    const reply = (key) => fromId === myId ? toast(t(key)) : guests.get(fromId)?.sender.push({ t: 'err', key });
    switch (msg.t) {
      case 'meta':
        if (state.status !== 'waiting' || me.submitted) return;
        me.file = msg.file ? {
          name: cleanFile(msg.file.name), size: Math.max(0, Number(msg.file.size) || 0),
          count: Math.min(100000, Math.max(1, parseInt(msg.file.count, 10) || 1)),
        } : null;
        break;
      case 'submit':
        if (state.status !== 'waiting') return;
        if (!me.file) return reply('errAttach');
        me.submitted = true;
        hostNotice('n_sent', { name: me.name }, me.id);
        hostTryTrade();
        break;
      case 'lock':
        if (fromId !== myId || state.status !== 'waiting') return;
        state.locked = !!msg.on;
        hostNotice(state.locked ? 'n_locked' : 'n_unlocked', {}, myId);
        break;
      case 'to': {
        if (state.status !== 'waiting' || me.submitted) return;
        const ids = Array.isArray(msg.to) ? [...new Set(msg.to.map(String))].filter((id) => id !== fromId && P(id)) : [];
        me.to = ids.length && ids.length < state.participants.length - 1 ? ids : null;
        break;
      }
      case 'say': hostSay(fromId, msg.text); return;
      case 'typing': hostTyping(fromId, !!msg.on); return;
      case 'react': hostReact(fromId, Number(msg.k), String(msg.emoji)); return;
      case 'got':
        me.received = true;
        hostCheckDone();
        break;
      case 'reqReturn':
        if (state.status !== 'traded' || state.returnRequestedBy) return;
        state.returnRequestedBy = me.id;
        state.participants.forEach((p) => { p.returnAccepted = p.id === me.id; });
        hostNotice('n_reqRet', { name: me.name }, me.id);
        hostCheckReturn();
        break;
      case 'accReturn':
        if (state.status !== 'traded' || !state.returnRequestedBy) return;
        me.returnAccepted = true;
        hostCheckReturn();
        break;
      case 'decReturn': {
        if (state.status !== 'traded' || !state.returnRequestedBy) return;
        const mine = state.returnRequestedBy === me.id;
        state.returnRequestedBy = null;
        state.participants.forEach((p) => { p.returnAccepted = false; });
        hostNotice(mine ? 'n_cancelRet' : 'n_declRet', { name: me.name }, me.id);
        break;
      }
      case 'fs': case 'fc': case 'fe':
        // Archivo de un invitado durante el tradeo: guardarlo y reenviarlo.
        if (state.status !== 'trading' || msg.owner !== fromId) return;
        onFileMessage(msg);
        { const to = recipientsOf(me); for (const [id, g] of guests) if (id !== fromId && to.includes(id)) g.sender.push(msg); }
        return;
      default: return;
    }
    hostBroadcast();
  }

  function hostTryTrade() {
    const list = state.participants;
    if (state.status !== 'waiting' || list.length !== state.capacity) return;
    if (!list.every((p) => p.submitted && p.file)) return;
    state.status = 'trading';
    list.forEach((p) => { p.received = sendersTo(p.id).length === 0; });
    hostNotice('n_allSent', {});
    for (const { sender } of guests.values()) sender.push({ t: 'send' });
    const mine = recipientsOf(P(myId));
    streamMyFile([...guests].filter(([id]) => mine.includes(id)).map(([, g]) => g.sender));
  }
  function hostCheckDone() {
    if (state.status !== 'trading') return;
    if (state.participants.every((p) => p.received)) {
      state.status = 'traded';
      hostNotice('n_traded', {});
    }
  }
  function hostCheckReturn() {
    if (state.participants.every((p) => p.returnAccepted)) {
      state.status = 'returned';
      state.returnRequestedBy = null;
      for (const { sender } of guests.values()) sender.push({ t: 'returned' });
      onReturned();
      hostNotice('n_returned', {});
    }
  }

  function startHost(name, capacity, pass) {
    const code = randomCode();
    peer = new Peer(PREFIX + code, peerOptions());
    peer.on('open', () => {
      isHost = true;
      myId = 'host';
      roomPass = pass;
      state = {
        code, capacity, status: 'waiting', hostId: myId, returnRequestedBy: null, locked: false, hasPass: !!pass,
        participants: [{ id: myId, name, file: null, submitted: false, returnAccepted: false, connected: true, received: false, to: null }],
      };
      show('room');
      render();
    });
    peer.on('connection', (conn) => {
      conn.on('open', () => {
        const id = conn.peer;
        const reject = (key) => { conn.send({ t: 'err', key, fatal: true }); setTimeout(() => conn.close(), 500); };
        let joined = false;
        conn.on('data', (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (!joined) {
            if (msg.t !== 'hello') return;
            if (state.status !== 'waiting') return reject('errStarted');
            if (state.locked) return reject('errLocked');
            if (roomPass && String(msg.pass || '') !== roomPass) return reject('errPass');
            if (state.participants.length >= state.capacity) return reject('errFull');
            joined = true;
            guests.set(id, { conn, sender: new Sender(conn) });
            const n = cleanName(msg.name);
            state.participants.push({ id, name: n, file: null, submitted: false, returnAccepted: false, connected: true, received: false, to: null });
            guests.get(id).sender.push({ t: 'welcome', you: id });
            guests.get(id).sender.push({ t: 'chatHistory', entries: chatLog.slice(-CHAT_HISTORY) });
            hostNotice('n_joined', { name: n }, id);
            hostBroadcast();
            return;
          }
          hostHandle(id, msg);
        });
        conn.on('close', () => {
          if (!joined || !guests.has(id)) return;
          guests.delete(id);
          if (typingMap.delete(id)) hostTypingBroadcast();
          const p = P(id);
          if (!p) return;
          if (state.status === 'waiting') {
            state.participants = state.participants.filter((x) => x.id !== id);
            state.participants.forEach((x) => { if (Array.isArray(x.to)) { x.to = x.to.filter((y) => y !== id); if (!x.to.length) x.to = null; } });
            hostNotice(kickedIds.delete(id) ? 'n_kicked' : 'n_left', { name: p.name });
          } else {
            p.connected = false;
            hostNotice('n_disc', { name: p.name });
          }
          hostBroadcast();
        });
      });
    });
    peer.on('error', (err) => {
      if (err.type === 'unavailable-id') { peer.destroy(); return startHost(name, capacity, pass); }
      if (!state) failHome(t('errCreate', { e: peerErrorText(err) }));
      else toast(t('errConnGeneric', { e: peerErrorText(err) }));
    });
    peer.on('disconnected', () => { if (peer && !peer.destroyed) peer.reconnect(); });
  }

  // ======================================================================
  // INVITADO
  // ======================================================================
  function startGuest(name, code, pass) {
    peer = new Peer(peerOptions());
    let welcomed = false;
    const timeout = setTimeout(() => { if (!welcomed) failHome(t('errConnect')); }, 15000);
    peer.on('open', () => {
      hostConn = peer.connect(PREFIX + code, { reliable: true });
      hostSender = new Sender(hostConn);
      hostConn.on('open', () => hostSender.push({ t: 'hello', name, pass }));
      hostConn.on('data', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.t) {
          case 'welcome': welcomed = true; clearTimeout(timeout); myId = msg.you; show('room'); break;
          case 'state': state = msg.state; render(); break;
          case 'notice': showNotice(String(msg.key), msg.vars || {}, !!msg.quiet); break;
          case 'err':
            if (msg.fatal) { clearTimeout(timeout); failHome(t(String(msg.key))); }
            else toast(t(String(msg.key)));
            break;
          case 'send': streamMyFile([hostSender]); break;
          case 'fs': case 'fc': case 'fe': onFileMessage(msg); break;
          case 'returned': onReturned(); break;
          case 'chat': addChatEntry(msg.entry); break;
          case 'chatHistory': (Array.isArray(msg.entries) ? msg.entries : []).forEach((e) => addChatEntry(e, true)); break;
          case 'typing': setTyping(Array.isArray(msg.ids) ? msg.ids : []); break;
          case 'react': applyReactions(Number(msg.k), msg.reactions || {}); break;
          case 'kicked': clearTimeout(timeout); failHome(t('kicked')); break;
        }
      });
      hostConn.on('close', () => {
        if (!state) return;
        if (state.status === 'traded' || state.status === 'returned') {
          toast(t('hostClosedKeep'));
          state.hostGone = true;
          render();
        } else {
          failHome(t('hostLeft'));
        }
      });
    });
    peer.on('error', (err) => {
      if (welcomed) return toast(t('errConnGeneric', { e: peerErrorText(err) }));
      clearTimeout(timeout);
      failHome(err.type === 'peer-unavailable' ? t('errBadCode') : t('errNoConn', { e: peerErrorText(err) }));
    });
  }

  function failHome(msg) {
    resetAll(); show('home'); busy(false);
    $('home-error').textContent = msg;
  }
  function peerErrorText(err) {
    const key = { 'browser-incompatible': 'pe_browser', network: 'pe_network', 'server-error': 'pe_server', 'socket-error': 'pe_server', 'peer-unavailable': 'pe_peer' }[err.type];
    return key ? t(key) : (err.message || String(err));
  }

  // Acción local: el anfitrión la procesa directamente, el invitado la envía.
  function action(msg) {
    if (!state) return;
    if (isHost) hostHandle(myId, msg);
    else if (hostSender) hostSender.push(msg);
  }

  // ======================================================================
  // Transferencia de archivos
  // ======================================================================
  async function streamMyFile(senders) {
    if (!myFile) return;
    const file = myFile;
    const meta = { name: cleanFile(file.name), size: file.size };
    sentBytes = 0; sendTotal = file.size * senders.length;
    await Promise.all(senders.map((s) => s.push({ t: 'fs', owner: myId, ...meta })));
    for (let off = 0; off < file.size; off += CHUNK) {
      const data = await file.slice(off, off + CHUNK).arrayBuffer();
      await Promise.all(senders.map((s) => s.push({ t: 'fc', owner: myId, data })));
      sentBytes += data.byteLength * senders.length;
      renderProgress();
    }
    await Promise.all(senders.map((s) => s.push({ t: 'fe', owner: myId })));
    renderProgress();
  }

  function onFileMessage(msg) {
    if (msg.owner === myId || !state || !isFor(msg.owner, myId)) return;
    if (msg.t === 'fs') {
      incoming[msg.owner] = { name: cleanFile(msg.name), size: Number(msg.size) || 0, got: 0, chunks: [] };
    } else if (msg.t === 'fc') {
      const f = incoming[msg.owner];
      if (!f) return;
      const buf = msg.data instanceof ArrayBuffer ? msg.data : new Uint8Array(msg.data).buffer;
      f.chunks.push(buf);
      f.got += buf.byteLength;
    } else if (msg.t === 'fe') {
      const f = incoming[msg.owner];
      if (!f) return;
      const blob = new Blob(f.chunks, { type: 'application/octet-stream' });
      const owner = msg.owner;
      received[owner] = { name: f.name, size: blob.size, url: URL.createObjectURL(blob), blob, hash: null };
      delete incoming[owner];
      sha256(blob).then((h) => { if (received[owner]) { received[owner].hash = h; render(); } }).catch(() => {});
      inspectArchive(blob, f.name).then((info) => { if (received[owner]) { received[owner].info = info; render(); } }).catch(() => {});
      const expected = sendersTo(myId).length;
      if (Object.keys(received).length >= expected) {
        if (isHost) hostHandle(myId, { t: 'got' });
        else hostSender.push({ t: 'got' });
      }
    }
    renderProgress();
  }

  function onReturned() {
    // Los archivos ajenos se borran de este navegador; cada uno conserva el suyo.
    dropReceived();
    incoming = {};
    saveHistory('returned');
    render();
  }

  // ======================================================================
  // Historial local (solo nombres, nunca contenido)
  // ======================================================================
  const HKEY = 'tradeos-history';
  const loadHistory = () => { try { return JSON.parse(localStorage.getItem(HKEY)) || []; } catch { return []; } };
  function saveHistory(status) {
    if (!state) return;
    const list = loadHistory();
    if (!historyId) historyId = `${state.code}-${Date.now()}`;
    const others = state.participants.filter((p) => p.id !== myId);
    const item = {
      id: historyId, code: state.code, ts: Date.now(), status,
      people: others.map((p) => p.name),
      sent: me().file ? me().file.name : '',
      got: others.filter((p) => p.file && recipientsOf(p).includes(myId)).map((p) => p.file.name),
    };
    const i = list.findIndex((x) => x.id === historyId);
    if (i >= 0) { item.ts = list[i].ts; list[i] = item; } else list.unshift(item);
    localStorage.setItem(HKEY, JSON.stringify(list.slice(0, 30)));
  }
  function renderHistory() {
    const list = loadHistory();
    $('history').classList.toggle('hidden', !list.length);
    const df = new Intl.DateTimeFormat(I18N.lang, { dateStyle: 'medium', timeStyle: 'short' });
    $('history-list').innerHTML = list.map((h) => `
      <li class="history-item">
        <div class="history-top">
          <span class="history-code">${esc(h.code)}</span>
          <span class="tag ${h.status === 'returned' ? 'gold' : 'ok'}">${t(h.status === 'returned' ? 'histReturned' : 'histTraded')}</span>
          <time class="muted">${esc(df.format(new Date(h.ts)))}</time>
        </div>
        <div class="history-row"><span class="muted">${t('histWith')}:</span> ${esc((h.people || []).join(', ') || '—')}</div>
        <div class="history-row"><span class="muted">${t('histSent')}:</span> ${esc(h.sent || '—')}</div>
        <div class="history-row"><span class="muted">${t('histGot')}:</span> ${esc((h.got || []).join(', ') || '—')}</div>
      </li>`).join('');
  }
  $('btn-clear-history').onclick = () => {
    if (!confirm(t('histConfirm'))) return;
    localStorage.removeItem(HKEY);
    renderHistory();
  };

  // ======================================================================
  // Interfaz: inicio
  // ======================================================================
  $('name').value = localStorage.getItem('tradeos-name') || '';
  const q = new URLSearchParams(location.search);
  if (q.get('code')) {
    $('code').value = q.get('code').toUpperCase().slice(0, 6);
    setTimeout(() => { $('console').scrollIntoView({ behavior: 'smooth', block: 'center' }); ($('name').value ? $('join-pass') : $('name')).focus({ preventScroll: true }); }, 300);
  }

  function getName() {
    const n = $('name').value.trim();
    if (!n) { $('home-error').textContent = t('errName'); $('name').focus(); return null; }
    localStorage.setItem('tradeos-name', n);
    $('home-error').textContent = '';
    return cleanName(n);
  }
  function busy(on) {
    $('btn-create').disabled = on; $('btn-join').disabled = on;
    if (on) $('home-error').textContent = t('connecting');
  }
  $('btn-create').onclick = () => {
    const name = getName(); if (!name) return;
    if (typeof Peer === 'undefined') { $('home-error').textContent = t('errLib'); return; }
    busy(true);
    startHost(name, Math.min(8, Math.max(2, parseInt($('capacity').value, 10) || 2)), $('create-pass').value.slice(0, 40));
  };
  $('btn-join').onclick = () => {
    const name = getName(); if (!name) return;
    const code = $('code').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) { $('home-error').textContent = t('errCode'); return; }
    if (typeof Peer === 'undefined') { $('home-error').textContent = t('errLib'); return; }
    busy(true); startGuest(name, code, $('join-pass').value.slice(0, 40));
  };
  $('code').addEventListener('keydown', (e) => e.key === 'Enter' && $('btn-join').click());
  $('join-pass').addEventListener('keydown', (e) => e.key === 'Enter' && $('btn-join').click());

  // Idioma
  $('lang').value = I18N.lang;
  function applyLang() {
    I18N.apply();
    [...$('capacity').options].forEach((o) => { o.textContent = t('nPeople', { n: o.value }); });
    $('chat-log').dataset.empty = t('chatEmpty');
    renderHistory();
    if (state) { render(); rebuildChat(); }
  }
  $('lang').onchange = () => { I18N.set($('lang').value); applyLang(); };

  // ======================================================================
  // Interfaz: sala
  // ======================================================================
  const inviteUrl = () => `${location.origin}${location.pathname}?code=${state.code}`;
  $('btn-copy').onclick = () => state && copyText(state.code, t('codeCopied'));
  $('btn-leave').onclick = () => {
    if (!confirm(isHost ? t('leaveHost') : t('leaveGuest'))) return;
    failHome('');
  };
  $('btn-send').onclick = () => { if (confirm(t('confirmSend'))) action({ t: 'submit' }); };
  $('btn-request-return').onclick = () => action({ t: 'reqReturn' });
  $('btn-accept-return').onclick = () => action({ t: 'accReturn' });
  $('btn-decline-return').onclick = () => action({ t: 'decReturn' });
  $('btn-lock').onclick = () => isHost && action({ t: 'lock', on: !state.locked });

  // Sonido y avisos
  const ICON_SOUND = ['<path d="M11 5L6 9H3v6h3l5 4V5zM22 9l-6 6M16 9l6 6" />', '<path d="M11 5L6 9H3v6h3l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />'];
  const ICON_BELL = ['<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0M3 3l18 18" />', '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0" />'];
  function setPref(id, on, icons, label, title) {
    const b = $(id);
    b.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">${icons[on ? 1 : 0]}</svg><span>${t(label)}</span><i class="switch" aria-hidden="true"></i>`;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
    b.title = t(title);
  }
  function renderToggles() {
    setPref('btn-sound', Sound.on, ICON_SOUND, 'soundLbl', Sound.on ? 'soundOn' : 'soundOff');
    setPref('btn-notif', Notif.on, ICON_BELL, 'notifLbl', Notif.on ? 'notifOn' : 'notifOff');
    $('btn-notif').classList.toggle('hidden', !('Notification' in window));
  }
  $('btn-sound').onclick = () => { Sound.on = !Sound.on; if (Sound.on) Sound.play('msg'); renderToggles(); };
  $('btn-notif').onclick = async () => {
    if (Notif.on) { localStorage.setItem('tradeos-notif', 'off'); return renderToggles(); }
    const perm = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (perm === 'granted') { localStorage.setItem('tradeos-notif', 'on'); toast(t('notifEnabled')); }
    else toast(t('notifDenied'));
    renderToggles();
  };

  // Invitar (enlace + QR)
  function qrSvg(text) {
    const qr = qrcode(0, 'M');
    qr.addData(text); qr.make();
    const n = qr.getModuleCount(), m = 2;
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + m} ${r + m}h1v1h-1z`;
    return `<svg viewBox="0 0 ${n + 2 * m} ${n + 2 * m}" shape-rendering="crispEdges" role="img" aria-label="QR"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#101113" stroke="none"/></svg>`;
  }
  function openShare() {
    if (!state) return;
    const url = inviteUrl();
    $('share-link').value = url;
    $('share-code').textContent = state.code;
    try { $('share-qr').innerHTML = qrSvg(url); } catch { $('share-qr').innerHTML = ''; }
    $('share-pass').classList.toggle('hidden', !state.hasPass);
    $('btn-native-share').classList.toggle('hidden', !navigator.share);
    $('share-modal').classList.remove('hidden');
    $('btn-copy-link').focus();
  }
  function closeShare() { $('share-modal').classList.add('hidden'); }
  $('btn-invite').onclick = openShare;
  $('share-close').onclick = closeShare;
  $('share-modal').addEventListener('click', (e) => { if (e.target === $('share-modal')) closeShare(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeShare(); hidePicker(); } });
  $('btn-copy-link').onclick = () => copyText($('share-link').value, t('linkCopied'));
  $('btn-native-share').onclick = () => {
    navigator.share({ title: 'Tradeos Minecraft', text: t('shareMsg', { code: state.code, url: inviteUrl() }), url: inviteUrl() }).catch(() => {});
  };

  // Elegir / soltar archivos (uno, varios o carpetas)
  const drop = $('drop');
  const canEditFile = () => state && state.status === 'waiting' && !me().submitted && !packing;
  drop.onclick = (e) => { if (e.target.closest('a, button')) return; if (canEditFile()) $('file').click(); };
  drop.onkeydown = (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), drop.click());
  $('btn-folder').onclick = () => canEditFile() && $('folder').click();
  $('file').onchange = (e) => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) pickFiles(fs.map((f) => ({ file: f, path: f.name }))); };
  $('folder').onchange = (e) => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) pickFiles(fs.map((f) => ({ file: f, path: f.webkitRelativePath || f.name })), true); };
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); if (canEditFile()) drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
  drop.addEventListener('drop', async (e) => {
    e.preventDefault();
    if (!canEditFile()) return;
    const items = [...(e.dataTransfer.items || [])].map((it) => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
    if (items.length) {
      const out = [];
      const walk = async (entry, prefix) => {
        if (entry.isFile) {
          const f = await new Promise((res, rej) => entry.file(res, rej));
          out.push({ file: f, path: prefix + f.name });
        } else if (entry.isDirectory) {
          const reader = entry.createReader();
          let batch;
          do {
            batch = await new Promise((res, rej) => reader.readEntries(res, rej));
            for (const c of batch) await walk(c, prefix + entry.name + '/');
          } while (batch.length);
        }
      };
      try { for (const it of items) await walk(it, ''); } catch (err) { console.error(err); }
      if (out.length) pickFiles(out, items.some((i) => i.isDirectory));
    } else if (e.dataTransfer.files.length) {
      pickFiles([...e.dataTransfer.files].map((f) => ({ file: f, path: f.name })));
    }
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  window.addEventListener('beforeunload', (e) => { if (state) { e.preventDefault(); e.returnValue = ''; } });

  async function pickFiles(list, fromFolder) {
    if (!canEditFile() || !list.length) return;
    let file;
    if (list.length === 1 && !fromFolder) {
      file = list[0].file;
      myFileCount = 1;
    } else {
      packing = true;
      render();
      try {
        const tops = new Set(list.map((x) => x.path.split('/')[0]));
        const allInOne = list.every((x) => x.path.includes('/')) && tops.size === 1;
        const base = allInOne ? [...tops][0] : `${me().name}-${list.length}`;
        const zip = await makeZip(list.map((x) => ({ name: x.path, blob: x.file })));
        file = new File([zip], `${cleanFile(base)}.zip`, { type: 'application/zip' });
        myFileCount = list.length;
      } catch (err) {
        console.error(err); toast(t('zipFail'));
        packing = false; render(); return;
      }
      packing = false;
    }
    if (!state || !canEditFile()) return;
    myFile = file; myHash = null;
    sha256(file).then((h) => { if (myFile === file) { myHash = h; render(); } }).catch(() => {});
    // Solo se comparte el NOMBRE, el tamaño y cuántos archivos hay dentro.
    action({ t: 'meta', file: { name: file.name, size: file.size, count: myFileCount } });
    render();
  }

  let ownUrl = null, ownUrlFile = null;
  function myFileUrl() {
    if (ownUrlFile !== myFile) { if (ownUrl) URL.revokeObjectURL(ownUrl); ownUrl = URL.createObjectURL(myFile); ownUrlFile = myFile; }
    return ownUrl;
  }

  function fileIcon(name, small) {
    const ext = extOf(name);
    const label = esc((ext || 'file').slice(0, 4).toUpperCase());
    return `<span class="ficon${small ? ' sm' : ''}${EXEC_EXT.includes(ext) ? ' exec' : ''}" aria-hidden="true">${label}</span>`;
  }
  function hashLine(hash) {
    if (!hash) return `<div class="hash"><span class="hash-label">SHA-256</span><span class="muted">${t('hashCalc')}</span></div>`;
    return `<div class="hash"><span class="hash-label">SHA-256</span><code title="${hash}">${hash.slice(0, 12)}…${hash.slice(-6)}</code>` +
      `<span class="hash-btns"><button class="mini" data-copy-hash="${hash}">${t('copyHash')}</button>` +
      `<a class="mini vt" href="https://www.virustotal.com/gui/file/${hash}" target="_blank" rel="noopener noreferrer">${t('vt')} ↗</a></span></div>`;
  }
  // Ficha del mod y contenido del .zip / .jar recibido (analizado en tu navegador)
  const openTrees = new Set();
  document.addEventListener('toggle', (e) => {
    const d = e.target;
    if (d.matches && d.matches('details[data-tree]')) { if (d.open) openTrees.add(d.dataset.tree); else openTrees.delete(d.dataset.tree); }
  }, true);
  function inspectHtml(owner, r) {
    if (!/\.(zip|jar|mrpack)$/i.test(r.name)) return '';
    const info = r.info;
    if (info === undefined) return `<div class="inspect muted">${t('inspecting')}</div>`;
    if (!info || info.error) return `<div class="inspect muted">${t('zipFail2')}</div>`;
    let html = '';
    const m = info.mod;
    if (m && m.kind === 'runnable') {
      html += `<div class="mod-warn">${t('runnable')}</div>`;
    } else if (m) {
      const rows = [[t('mLoader'), m.loader], [t('mVersion'), m.version], [t('mMc'), m.mc], [t('mMods'), m.mods]].filter(([, v]) => v);
      html += `<div class="mod-card"><div class="mod-head"><span class="mod-kind">${t(m.kind === 'plugin' ? 'kPlugin' : m.kind === 'pack' ? 'kPack' : 'kMod')}</span><b>${esc(m.name || r.name)}</b></div>` +
        (rows.length ? `<div class="mod-rows">${rows.map(([k, v]) => `<span><em>${k}</em>${esc(v)}</span>`).join('')}</div>` : '') + '</div>';
    } else if (/\.jar$/i.test(r.name)) {
      html += `<div class="inspect muted">${t('noModInfo')}</div>`;
    }
    if (!/\.jar$/i.test(r.name) && info.files) {
      const shown = info.entries.slice(0, 150);
      html += `<details class="zip-tree" data-tree="${esc(owner)}"${openTrees.has(owner) ? ' open' : ''}><summary>${t('zipSee', { files: info.files })}${info.dirs ? t('zipDirs', { dirs: info.dirs }) : ''}</summary><ul>` +
        shown.map((e) => `<li${e.exec ? ' class="exec"' : ''}><span>${esc(e.name)}</span><small>${fmtSize(e.size)}</small></li>`).join('') +
        (info.files > shown.length ? `<li class="more">${t('zipMore', { n: info.files - shown.length })}</li>` : '') + '</ul></details>';
    }
    if (info.execs && info.execs.length) html += `<div class="mod-warn">${t('zipExec', { list: esc(info.execs.slice(0, 5).join(', ')) })}</div>`;
    return html;
  }

  // Tradeo dirigido: elegir quién recibe tu archivo
  $('send-to-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-to]');
    if (!b || !state || !canEditFile()) return;
    const others = state.participants.filter((p) => p.id !== myId).map((p) => p.id);
    const sel = new Set(recipientsOf(me()));
    if (sel.has(b.dataset.to)) sel.delete(b.dataset.to); else sel.add(b.dataset.to);
    if (!sel.size) return toast(t('errNoRecipient'));
    action({ t: 'to', to: sel.size === others.length ? null : [...sel] });
  });

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-copy-hash]');
    if (b) copyText(b.dataset.copyHash, t('hashCopied'));
  });

  function triggerDownload(url, name) {
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  }
  // Descargar todo: todos los archivos recibidos (nunca el tuyo) en un .zip.
  $('btn-download-all').onclick = async () => {
    const files = state.participants.filter((p) => p.id !== myId && received[p.id]).map((p) => received[p.id]);
    if (!files.length) return;
    if (files.length === 1) return triggerDownload(files[0].url, files[0].name);
    const btn = $('btn-download-all');
    btn.disabled = true; btn.textContent = t('preparing');
    try {
      const zip = await makeZip(files.map((f) => ({ name: f.name, blob: f.blob })));
      const url = URL.createObjectURL(zip);
      triggerDownload(url, `tradeo-${state.code}.zip`);
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      console.error(e);
      toast(t('zipFail'));
    } finally {
      btn.disabled = false; render();
    }
  };

  // ======================================================================
  // Chat (interfaz)
  // ======================================================================
  const chatEl = $('chat');
  const chatLogEl = $('chat-log');
  const chatInput = $('chat-input');
  const baseTitle = document.title;
  const wideChat = window.matchMedia('(min-width: 980px)');
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString(I18N.lang, { hour: '2-digit', minute: '2-digit' });
  const chatVisible = () => !document.hidden && (wideChat.matches || chatEl.classList.contains('open'));
  const myName = () => (state && me().name) || '';

  // Resalta @Nombre de los participantes
  function renderMentions(text) {
    let html = esc(text);
    if (!state) return html;
    const names = state.participants.map((p) => p.name).sort((a, b) => b.length - a.length);
    for (const n of names) {
      const re = new RegExp('@' + esc(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w])', 'gi');
      html = html.replace(re, (m) => `<span class="mention${n === myName() ? ' me' : ''}">${m}</span>`);
    }
    return html;
  }
  const mentionsMe = (text) => !!myName() && new RegExp('@' + myName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w])', 'i').test(text);

  function reactionsHtml(k, reactions) {
    const items = Object.entries(reactions || {}).filter(([e, ids]) => REACTIONS.includes(e) && Array.isArray(ids) && ids.length);
    return items.map(([e, ids]) => `<button class="reaction${ids.includes(myId) ? ' mine' : ''}" data-react="${e}" data-k="${k}">${e} <span>${ids.length}</span></button>`).join('');
  }
  function applyReactions(k, reactions) {
    const ce = chatEntries.find((x) => x.k === k);
    if (ce) ce.reactions = reactions;
    const box = chatLogEl.querySelector(`li[data-k="${k}"] .reactions`);
    if (box) box.innerHTML = reactionsHtml(k, reactions);
  }

  function entryEl(e) {
    const ts = Number(e.ts) || Date.now();
    const li = document.createElement('li');
    if (e.kind === 'sys') {
      li.className = 'chat-sys';
      li.textContent = e.key ? t(String(e.key), e.vars || {}) : String(e.text || '');
    } else {
      const mine = e.from === myId;
      const prev = lastChatEntry;
      const grouped = prev && prev.kind === 'msg' && prev.from === e.from && ts - prev.ts < 120000;
      const ment = !mine && mentionsMe(e.text || '');
      li.className = 'chat-msg' + (mine ? ' mine' : '') + (grouped ? ' grouped' : '') + (ment ? ' mentioned' : '');
      li.dataset.k = Number(e.k) || 0;
      li.innerHTML = (grouped ? '' : `<div class="chat-meta"><span class="chat-avatar" style="background:${avatarColor(String(e.from || '?'))}">${esc(String(e.name || '?').charAt(0))}</span><b>${mine ? t('youShort') : esc(e.name || '')}</b><time>${fmtTime(ts)}</time></div>`) +
        `<div class="chat-line"><div class="chat-bubble">${renderMentions(e.text || '')}</div><button class="react-btn" data-pick="${Number(e.k) || 0}" title="${t('react')}" aria-label="${t('react')}"><svg viewBox="0 0 24 24" width="15" height="15"><circle cx="12" cy="12" r="9" /><path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01" /></svg></button></div>` +
        `<div class="reactions">${reactionsHtml(Number(e.k) || 0, e.reactions)}</div>`;
    }
    lastChatEntry = { kind: e.kind, from: e.from, ts };
    return li;
  }
  function addChatEntry(e, fromHistory) {
    if (!e || typeof e !== 'object') return;
    chatEntries.push(e);
    if (chatEntries.length > 300) chatEntries.shift();
    const nearBottom = chatLogEl.scrollHeight - chatLogEl.scrollTop - chatLogEl.clientHeight < 80;
    chatLogEl.appendChild(entryEl(e));
    while (chatLogEl.children.length > 300) chatLogEl.firstChild.remove();
    if (nearBottom || e.from === myId || fromHistory) chatLogEl.scrollTop = chatLogEl.scrollHeight;
    if (fromHistory || e.kind !== 'msg' || e.from === myId) return;
    const ment = mentionsMe(e.text || '');
    if (!chatVisible()) { unread++; updateUnread(); }
    if (ment) { Sound.play('mention'); Notif.show(t('notifMention', { name: e.name }), e.text); }
    else if (!chatVisible()) { Sound.play('msg'); Notif.show(t('notifMsg', { name: e.name }), e.text); }
  }
  function rebuildChat() {
    const list = chatEntries;
    chatEntries = []; lastChatEntry = null; chatLogEl.innerHTML = '';
    list.forEach((e) => { chatEntries.push(e); chatLogEl.appendChild(entryEl(e)); });
    chatLogEl.scrollTop = chatLogEl.scrollHeight;
  }
  function updateUnread() {
    const b = $('chat-badge');
    b.textContent = unread > 99 ? '99+' : String(unread);
    b.classList.toggle('hidden', unread === 0);
    document.title = unread && document.hidden ? `(${unread}) ${baseTitle}` : baseTitle;
  }
  function clearUnread() { if (chatVisible()) { unread = 0; updateUnread(); } }
  document.addEventListener('visibilitychange', clearUnread);
  wideChat.addEventListener?.('change', clearUnread);

  let typingIds = [];
  function setTyping(ids) {
    typingIds = ids;
    if (!state) return;
    const names = ids.filter((id) => id !== myId).map((id) => (state.participants.find((p) => p.id === id) || {}).name).filter(Boolean);
    $('chat-typing').innerHTML = !names.length ? '' :
      `<span class="dots"><i></i><i></i><i></i></span>${esc(names.length === 1 ? t('typing1', { a: names[0] }) : names.length === 2 ? t('typing2', { a: names[0], b: names[1] }) : t('typingN'))}`;
  }
  function resetChatUI() {
    chatLogEl.innerHTML = ''; chatEntries = []; lastChatEntry = null; unread = 0; updateUnread();
    $('chat-typing').innerHTML = ''; chatInput.value = ''; typingOn = false; typingIds = [];
    hideSuggest(); hidePicker();
    chatEl.classList.remove('open'); document.body.classList.remove('chat-open');
  }

  let typingOn = false, typingSentAt = 0;
  function sendTyping(on) {
    typingOn = on; typingSentAt = Date.now();
    if (isHost) hostTyping(myId, on);
    else if (hostSender) hostSender.push({ t: 'typing', on });
  }

  // Autocompletar @menciones
  function mentionQuery() {
    const pos = chatInput.selectionStart ?? chatInput.value.length;
    const m = chatInput.value.slice(0, pos).match(/(^|\s)@([^@\s]*)$/);
    return m ? { start: pos - m[2].length - 1, text: m[2].toLowerCase(), pos } : null;
  }
  function updateSuggest() {
    const mq = state && mentionQuery();
    const box = $('chat-suggest');
    if (!mq) return hideSuggest();
    const names = state.participants.filter((p) => p.id !== myId && p.name.toLowerCase().startsWith(mq.text)).map((p) => p.name);
    if (!names.length) return hideSuggest();
    box.innerHTML = names.map((n) => `<button type="button" data-mention="${esc(n)}">@${esc(n)}</button>`).join('');
    box.classList.remove('hidden');
  }
  function hideSuggest() { $('chat-suggest').classList.add('hidden'); }
  $('chat-suggest').addEventListener('mousedown', (e) => e.preventDefault());
  $('chat-suggest').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mention]');
    const mq = mentionQuery();
    if (!b || !mq) return;
    const ins = `@${b.dataset.mention} `;
    chatInput.value = (chatInput.value.slice(0, mq.start) + ins + chatInput.value.slice(mq.pos)).slice(0, 500);
    const caret = mq.start + ins.length;
    chatInput.focus(); chatInput.setSelectionRange(caret, caret);
    hideSuggest();
  });

  chatInput.addEventListener('input', () => {
    updateSuggest();
    if (!state) return;
    const has = chatInput.value.trim().length > 0;
    if (has && (!typingOn || Date.now() - typingSentAt > 3000)) sendTyping(true);
    else if (!has && typingOn) sendTyping(false);
  });
  chatInput.addEventListener('click', updateSuggest);
  chatInput.addEventListener('blur', () => { if (typingOn) sendTyping(false); setTimeout(hideSuggest, 150); });
  $('chat-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = cleanText(chatInput.value);
    if (!text || !state) return;
    if (isHost) hostSay(myId, text);
    else if (hostSender) hostSender.push({ t: 'say', text });
    typingOn = false;
    chatInput.value = '';
    hideSuggest();
    chatInput.focus();
  });
  $('chat-emojis').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-emoji]');
    if (!b) return;
    const pos = chatInput.selectionStart ?? chatInput.value.length;
    chatInput.value = (chatInput.value.slice(0, pos) + b.dataset.emoji + chatInput.value.slice(pos)).slice(0, 500);
    chatInput.focus();
    chatInput.setSelectionRange(pos + b.dataset.emoji.length, pos + b.dataset.emoji.length);
    chatInput.dispatchEvent(new Event('input'));
  });

  // Reacciones
  const picker = $('react-picker');
  picker.innerHTML = REACTIONS.map((e) => `<button type="button" data-pick-emoji="${e}">${e}</button>`).join('');
  let pickerK = null;
  function hidePicker() { picker.classList.add('hidden'); pickerK = null; }
  chatLogEl.addEventListener('click', (e) => {
    const r = e.target.closest('[data-react]');
    if (r) return action({ t: 'react', k: Number(r.dataset.k), emoji: r.dataset.react });
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    const k = Number(b.dataset.pick);
    if (pickerK === k && !picker.classList.contains('hidden')) return hidePicker();
    pickerK = k;
    picker.classList.remove('hidden');
    const rect = b.getBoundingClientRect();
    const w = picker.offsetWidth, h = picker.offsetHeight;
    picker.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, rect.left + rect.width / 2 - w / 2)) + 'px';
    picker.style.top = Math.max(8, rect.top - h - 6) + 'px';
  });
  picker.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick-emoji]');
    if (b && pickerK != null) action({ t: 'react', k: pickerK, emoji: b.dataset.pickEmoji });
    hidePicker();
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#react-picker, [data-pick]')) hidePicker(); });
  chatLogEl.addEventListener('scroll', hidePicker);

  $('chat-fab').onclick = () => {
    chatEl.classList.add('open'); document.body.classList.add('chat-open');
    chatLogEl.scrollTop = chatLogEl.scrollHeight;
    clearUnread();
    setTimeout(() => chatInput.focus(), 50);
  };
  $('chat-close').onclick = () => { chatEl.classList.remove('open'); document.body.classList.remove('chat-open'); hidePicker(); };
  $('people').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-kick]');
    if (!b || !state) return;
    const p = state.participants.find((x) => x.id === b.dataset.kick);
    if (p && confirm(t('kickConfirm', { name: p.name }))) hostKick(p.id);
  });

  // ======================================================================
  // Render
  // ======================================================================
  const me = () => state.participants.find((p) => p.id === myId) || { file: null, submitted: false, name: '' };

  function renderSteps(all) {
    const full = all.length >= state.capacity;
    const active = state.status === 'waiting' ? (full ? 2 : 1) : state.status === 'trading' ? 3 : 5;
    document.querySelectorAll('#steps li').forEach((li) => {
      const n = Number(li.dataset.step);
      li.classList.toggle('done', n < active);
      li.classList.toggle('active', n === active);
    });
  }
  function tradeProgress() {
    let got = 0, total = 0;
    for (const p of sendersTo(myId)) {
      total += p.file.size;
      if (received[p.id]) got += p.file.size;
      else if (incoming[p.id]) got += incoming[p.id].got;
    }
    return { got: got + sentBytes, total: total + sendTotal };
  }
  // Velocidad media suavizada y tiempo restante
  let speed = null;
  function fmtEta(sec) {
    sec = Math.max(1, Math.round(sec));
    return sec < 60 ? t('etaS', { s: sec }) : t('etaM', { m: Math.floor(sec / 60), s: sec % 60 });
  }
  function renderProgress() {
    if (!state) return;
    const on = state.status === 'trading';
    $('trade-progress').classList.toggle('hidden', !on);
    if (!on) { speed = null; return; }
    const { got, total } = tradeProgress();
    const pct = total ? Math.min(100, Math.round(got / total * 100)) : 100;
    $('trade-progress-bar').style.width = pct + '%';
    const now = performance.now();
    if (!speed) speed = { t: now, bytes: got, rate: 0 };
    else if (now - speed.t >= 400) {
      const inst = (got - speed.bytes) / ((now - speed.t) / 1000);
      speed.rate = speed.rate ? speed.rate * 0.7 + inst * 0.3 : inst;
      speed.t = now; speed.bytes = got;
    }
    $('status').textContent = speed.rate > 0 && pct < 100
      ? t('stTradingEta', { pct, speed: fmtSize(Math.round(speed.rate)), eta: fmtEta((total - got) / speed.rate) })
      : t('stTrading', { pct });
  }
  setInterval(() => { if (state && state.status === 'trading') renderProgress(); }, 1000);

  let savedTraded = false;
  function render() {
    if (!state || !myId) return;
    busy(false); $('home-error').textContent = '';
    const my = me();
    const all = state.participants;
    const sent = all.filter((p) => p.submitted).length;
    $('room-code').innerHTML = [...state.code].map((c) => `<span>${esc(c)}</span>`).join('');
    $('room-code').setAttribute('aria-label', state.code);
    $('count').textContent = `(${all.length}/${state.capacity})`;
    $('badge-locked').classList.toggle('hidden', !state.locked || state.status !== 'waiting');
    $('badge-pass').classList.toggle('hidden', !state.hasPass);
    $('btn-lock').classList.toggle('hidden', !isHost || state.status !== 'waiting');
    $('btn-lock-text').textContent = t(state.locked ? 'unlock' : 'lock');
    $('btn-invite').classList.toggle('hidden', state.status !== 'waiting');
    renderToggles();

    if (state.status === 'traded' && !savedTraded) { savedTraded = true; saveHistory('traded'); }
    if (state.status === 'waiting') savedTraded = false;

    const st = $('status');
    st.className = 'status';
    const v = { n: all.length, cap: state.capacity, code: state.code, sent };
    if (state.status === 'waiting') {
      if (!my.submitted) {
        st.classList.add('warn');
        st.textContent = t(my.file ? 'stPress' : 'stAttach') + (all.length < state.capacity ? t('stMissing', v) : '');
      } else {
        st.classList.add('info');
        st.textContent = all.length < state.capacity ? t('stSentWaitPlayers', v) : t('stSentWaitOthers', v);
      }
    } else if (state.status === 'trading') {
      st.classList.add('info');
    } else if (state.status === 'traded') {
      st.classList.add('ok');
      st.textContent = t('stTraded');
      if (!sendersTo(myId).length) st.textContent += ' ' + t('notForYou');
    } else {
      st.classList.add('info');
      st.textContent = t('stReturned');
    }
    if (state.hostGone) st.textContent += t('stHostGone');
    renderProgress();
    renderSteps(all);

    // Panel "Descargar todo" + aviso de seguridad
    const got = all.filter((p) => p.id !== myId && received[p.id]);
    const showDl = state.status === 'traded' && got.length > 0;
    $('download-panel').classList.toggle('hidden', !showDl);
    if (!showDl) $('recv-list').innerHTML = '';
    if (showDl) {
      const total = got.reduce((n, p) => n + received[p.id].size, 0);
      const names = got.map((p) => p.name).join(', ');
      $('download-summary').textContent = got.length > 1 ? t('dlSummaryN', { n: got.length, names, size: fmtSize(total) }) : t('dlSummary1', { names, size: fmtSize(total) });
      if (!$('btn-download-all').disabled) $('btn-download-all').textContent = t(got.length > 1 ? 'dlAll' : 'dl');
      $('recv-list').innerHTML = got.map((p) => {
        const r = received[p.id];
        const ex = EXEC_EXT.includes(extOf(r.name));
        return `<li class="recv${ex ? ' exec' : ''}">${fileIcon(r.name)}<div class="recv-info"><div class="recv-name">${esc(r.name)}</div>` +
          `<div class="muted">${t('recvFrom', { name: esc(p.name) })} · ${fmtSize(r.size)}</div>${hashLine(r.hash)}${inspectHtml(p.id, r)}</div>` +
          `<a class="dl" download="${esc(r.name)}" href="${r.url}"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M4 19h16" /></svg>${t('dl')}</a></li>`;
      }).join('');
      const execs = got.map((p) => received[p.id].name).filter((n) => EXEC_EXT.includes(extOf(n)));
      got.forEach((p) => { const r = received[p.id]; ((r.info && r.info.execs) || []).forEach((n) => execs.push(`${r.name} › ${n}`)); });
      $('safety').classList.toggle('danger', execs.length > 0);
      $('safety-text').textContent = execs.length ? t('warnExec', { list: execs.join(', ') }) : t('warnGeneral');
    }

    // Mi archivo
    const locked = state.status !== 'waiting' || my.submitted;
    drop.classList.toggle('locked', locked || packing);
    if (packing) {
      $('drop-text').innerHTML = `<div class="drop-empty"><span class="big-ico spin"><svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-6.2-8.6" /></svg></span>${t('preparing')}</div>`;
    } else if (my.file) {
      const ownDl = state.status === 'returned' && myFile
        ? `<div><a class="dl" download="${esc(cleanFile(myFile.name))}" href="${myFileUrl()}">⬇ ${t('downloadMine')}</a></div>` : '';
      const count = my.file.count > 1 ? ` · ${t('packedInfo', { n: my.file.count })}` : '';
      const hint = locked ? (my.submitted && state.status === 'waiting' ? ` · ${t('sentLock')}` : '') : ` · ${t('changeHint')}`;
      $('drop-text').innerHTML = `<div class="file-card">${fileIcon(my.file.name)}<div><div class="fname">${esc(my.file.name)}</div><div class="muted">${fmtSize(my.file.size)}${count}${hint}</div>${ownDl}</div></div>` +
        (myFile ? `<div class="own-hash"><span class="muted">${t('yourHash')}</span>${myHash ? `<code>${myHash.slice(0, 16)}…${myHash.slice(-8)}</code>` : `<span class="muted">${t('hashCalc')}</span>`}</div>` : '');
    } else {
      $('drop-text').innerHTML = `<div class="drop-empty"><span class="big-ico"><svg viewBox="0 0 24 24"><path d="M12 15V3M7 8l5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" /></svg></span>${t('dropHere')}<div class="muted">${t('dropHint')}</div></div>`;
    }
    $('btn-send').classList.toggle('hidden', state.status !== 'waiting' || my.submitted);
    $('btn-send').disabled = !my.file || packing;
    $('btn-folder').classList.toggle('hidden', locked);
    $('btn-folder').disabled = packing;
    $('send-note').classList.toggle('hidden', state.status !== 'waiting');
    const others = all.filter((p) => p.id !== myId);
    const showTo = state.capacity > 2 && others.length > 1 && !locked;
    $('send-to').classList.toggle('hidden', !showTo);
    if (showTo) {
      const sel = recipientsOf(my);
      $('send-to-chips').innerHTML = others.map((p) => `<button type="button" class="to-chip${sel.includes(p.id) ? ' on' : ''}" data-to="${esc(p.id)}" aria-pressed="${sel.includes(p.id)}">` +
        `<span class="to-check" aria-hidden="true"></span>${esc(p.name)}</button>`).join('');
    }

    // Participantes
    const items = all.map((p) => {
      const isMe = p.id === myId;
      let tag;
      if (state.status === 'waiting') tag = p.submitted ? `<span class="tag ok">${t('tagSent')}</span>` : `<span class="tag wait">${t('tagWaiting')}</span>`;
      else if (state.status === 'trading') tag = p.received ? `<span class="tag ok">${t('tagRecv')}</span>` : `<span class="tag wait">${t('tagTransfer')}</span>`;
      else if (state.status === 'traded' && state.returnRequestedBy) tag = p.returnAccepted ? `<span class="tag gold">${t('tagAcceptRet')}</span>` : `<span class="tag wait">${t('tagPending')}</span>`;
      else if (state.status === 'traded') tag = `<span class="tag ok">${t('tagTraded')}</span>`;
      else tag = `<span class="tag gold">${t('tagReturned')}</span>`;
      const off = p.connected ? '' : `<span class="tag off">${t('tagOffline')}</span>`;
      const count = p.file && p.file.count > 1 ? ` · ${t('packedInfo', { n: p.file.count })}` : '';
      const toTxt = state.capacity > 2 && all.length > 2 ? ` · <span class="to-txt">${t('toArrow', { names: Array.isArray(p.to) ? recipientsOf(p).map((id) => esc((P(id) || {}).name || '?')).join(', ') : t('toEveryone') })}</span>` : '';
      const fileTxt = p.file ? `${fileIcon(p.file.name, true)}<span><b>${esc(p.file.name)}</b> · ${fmtSize(p.file.size)}${count}${toTxt}</span>` : t('noFile');
      const kick = isHost && !isMe && state.status === 'waiting' ? `<button class="kick" data-kick="${esc(p.id)}" title="${t('kickTitle')}">${t('kick')}</button>` : '';
      return `<li class="person${isMe ? ' me' : ''}">
        <div class="avatar" style="background:${avatarColor(p.id)}">${esc(p.name.charAt(0))}</div>
        <div class="pinfo"><div class="pname">${esc(p.name)}${isMe ? ` <span class="muted">${t('you')}</span>` : ''}${p.id === state.hostId ? ` <span class="muted">· ${t('host')}</span>` : ''}</div>
        <div class="pfile">${fileTxt}</div></div>
        <div class="right">${tag}${off}${kick}</div>
      </li>`;
    });
    for (let i = all.length; i < state.capacity; i++) {
      items.push(`<li class="person slot-empty"><div class="avatar"></div><div class="muted">${t('freeSlot')}</div><div></div></li>`);
    }
    $('people').innerHTML = items.join('');
    $('chat-online').textContent = t('online', { n: all.filter((p) => p.connected).length });
    setTyping(typingIds);

    // Devolución
    $('return-panel').classList.toggle('hidden', state.status !== 'traded' && state.status !== 'returned');
    const req = state.returnRequestedBy && all.find((p) => p.id === state.returnRequestedBy);
    const pending = state.status === 'traded' && !!state.returnRequestedBy;
    const canAct = !state.hostGone;
    $('btn-request-return').classList.toggle('hidden', state.status !== 'traded' || pending || !canAct);
    $('btn-accept-return').classList.toggle('hidden', !pending || my.returnAccepted || !canAct);
    $('btn-decline-return').classList.toggle('hidden', !pending || !canAct);
    $('btn-decline-return').textContent = t(pending && state.returnRequestedBy === myId ? 'cancelReq' : 'decline');
    if (state.status === 'returned') $('return-text').textContent = t('retDone');
    else if (pending) $('return-text').textContent = t('retPending', { name: req ? req.name : t('someone'), acc: all.filter((p) => p.returnAccepted).length, n: all.length });
    else $('return-text').textContent = t('retIdle');
  }

  applyLang();
})();
