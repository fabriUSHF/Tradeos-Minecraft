// Tradeos Minecraft by EventsMC
// Intercambio de archivos P2P (WebRTC con PeerJS). Quien crea la sala es el
// anfitrión: guarda el estado de la sala y reenvía los archivos a los demás.
// Ningún archivo sale del navegador de su dueño hasta que TODOS han enviado.
(() => {
  const $ = (id) => document.getElementById(id);
  const PREFIX = 'tradeos-eventsmc-v1-';
  const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const CHUNK = 16 * 1024;
  const MAX_BUFFERED = 2 * 1024 * 1024;

  // ---------- utilidades ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
  const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 24) || 'Jugador';
  const cleanText = (t) => String(t || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 500);
  const cleanFile = (n) => String(n || 'archivo').replace(/[\/\\\u0000-\u001f]/g, '_').slice(0, 200);
  const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 4000);
  }
  function avatarColor(id) {
    let h = 0;
    for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
    return `hsl(${h} 6% ${26 + (h % 5) * 4}%)`;
  }
  function show(screen) {
    $('home').classList.toggle('hidden', screen !== 'home');
    $('room').classList.toggle('hidden', screen !== 'room');
  }
  function peerOptions() {
    // Para pruebas locales: ?peerhost=localhost&peerport=9000&noice=1
    const q = new URLSearchParams(location.search);
    const o = { debug: 0 };
    if (q.get('peerhost')) Object.assign(o, { host: q.get('peerhost'), port: Number(q.get('peerport') || 9000), path: q.get('peerpath') || '/', secure: false });
    if (q.get('noice')) o.config = { iceServers: [] };
    return o;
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
            const done = () => { dc.removeEventListener('bufferedamountlow', done); clearTimeout(t); r(); };
            const t = setTimeout(done, 500);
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

  // ---------- estado local ----------
  let peer = null;
  let isHost = false;
  let myId = null;
  let myFile = null;        // File elegido por mí
  let state = null;         // estado de la sala (copia del anfitrión)
  let hostConn = null;      // invitado: conexión con el anfitrión
  let hostSender = null;
  const guests = new Map(); // anfitrión: id -> { conn, sender }
  let incoming = {};        // owner -> { name, size, got, chunks }
  let received = {};        // owner -> { name, size, url }
  let sentBytes = 0;
  let sendTotal = 0;
  // Chat
  let chatLog = [];            // anfitrión: historial de la sala
  let chatSeq = 0;
  const typingMap = new Map(); // anfitrión: id -> último aviso de "escribiendo"
  const kickedIds = new Set(); // anfitrión: expulsados pendientes de cerrar
  const chatRate = new Map();  // anfitrión: id -> marcas de tiempo recientes
  let lastChatEntry = null;
  let unread = 0;

  function resetAll() {
    try { peer && peer.destroy(); } catch {}
    peer = null; isHost = false; myId = null; myFile = null; state = null;
    hostConn = null; hostSender = null; guests.clear();
    dropReceived(); incoming = {}; sentBytes = 0; sendTotal = 0;
    chatLog = []; chatSeq = 0; typingMap.clear(); kickedIds.clear(); chatRate.clear();
    resetChatUI();
  }
  function dropReceived() {
    for (const r of Object.values(received)) URL.revokeObjectURL(r.url);
    received = {};
  }

  // ======================================================================
  // ANFITRIÓN: lógica de la sala
  // ======================================================================
  function hostBroadcast() {
    for (const { sender } of guests.values()) sender.push({ t: 'state', state });
    render();
  }
  function hostNotice(msg, exceptId) {
    for (const [id, { sender }] of guests) if (id !== exceptId) sender.push({ t: 'notice', msg });
    if (exceptId !== myId) toast(msg);
    hostChat({ kind: 'sys', text: msg });
  }

  // ---------- Chat (anfitrión) ----------
  const CHAT_HISTORY = 50;
  function hostChat(entry) {
    entry.ts = Date.now();
    entry.k = ++chatSeq;
    chatLog.push(entry);
    if (chatLog.length > 200) chatLog.shift();
    for (const { sender } of guests.values()) sender.push({ t: 'chat', entry });
    addChatEntry(entry);
  }
  function hostSay(fromId, text) {
    const p = P(fromId);
    text = cleanText(text);
    if (!p || !text) return;
    // Máximo 6 mensajes cada 5 segundos por persona
    const now = Date.now();
    const recent = (chatRate.get(fromId) || []).filter((t) => now - t < 5000);
    if (recent.length >= 6) {
      if (fromId === myId) toast('Vas muy rápido, espera un momento.');
      else guests.get(fromId)?.sender.push({ t: 'err', msg: 'Vas muy rápido, espera un momento.' });
      return;
    }
    recent.push(now); chatRate.set(fromId, recent);
    const wasTyping = typingMap.delete(fromId);
    hostChat({ kind: 'msg', from: fromId, name: p.name, text });
    if (wasTyping) hostTypingBroadcast();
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
    for (const [id, t] of typingMap) if (Date.now() - t > 6000) { typingMap.delete(id); changed = true; }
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
  const P = (id) => state.participants.find((p) => p.id === id);

  function hostHandle(fromId, msg) {
    const me = P(fromId);
    if (!me) return;
    const reply = (m) => fromId === myId ? toast(m) : guests.get(fromId)?.sender.push({ t: 'err', msg: m });
    switch (msg.t) {
      case 'meta':
        if (state.status !== 'waiting' || me.submitted) return;
        me.file = msg.file ? { name: cleanFile(msg.file.name), size: Math.max(0, Number(msg.file.size) || 0) } : null;
        break;
      case 'submit':
        if (state.status !== 'waiting') return;
        if (!me.file) return reply('Primero adjunta un archivo.');
        me.submitted = true;
        hostNotice(`${me.name} envió su archivo.`, me.id);
        hostTryTrade();
        break;
      case 'say':
        hostSay(fromId, msg.text);
        return;
      case 'typing':
        hostTyping(fromId, !!msg.on);
        return;
      case 'got':
        me.received = true;
        hostCheckDone();
        break;
      case 'reqReturn':
        if (state.status !== 'traded' || state.returnRequestedBy) return;
        state.returnRequestedBy = me.id;
        state.participants.forEach((p) => { p.returnAccepted = p.id === me.id; });
        hostNotice(`${me.name} pidió una devolución.`, me.id);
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
        hostNotice(mine ? `${me.name} canceló la petición de devolución.` : `${me.name} rechazó la devolución.`, me.id);
        break;
      }
      case 'fs': case 'fc': case 'fe':
        // Archivo de un invitado durante el tradeo: guardarlo y reenviarlo.
        if (state.status !== 'trading' || msg.owner !== fromId) return;
        onFileMessage(msg);
        for (const [id, g] of guests) if (id !== fromId) g.sender.push(msg);
        return; // sin broadcast por cada trozo
      default: return;
    }
    hostBroadcast();
  }

  function hostTryTrade() {
    const list = state.participants;
    if (state.status !== 'waiting' || list.length !== state.capacity) return;
    if (!list.every((p) => p.submitted && p.file)) return;
    state.status = 'trading';
    list.forEach((p) => { p.received = false; });
    hostNotice('¡Todos enviaron! Intercambiando archivos…');
    for (const { sender } of guests.values()) sender.push({ t: 'send' });
    streamMyFile([...guests.values()].map((g) => g.sender));
  }
  function hostCheckDone() {
    if (state.status !== 'trading') return;
    if (state.participants.every((p) => p.received)) {
      state.status = 'traded';
      hostNotice('¡Intercambio completado! Ya puedes descargar los archivos de los demás.');
    }
  }
  function hostCheckReturn() {
    if (state.participants.every((p) => p.returnAccepted)) {
      state.status = 'returned';
      state.returnRequestedBy = null;
      for (const { sender } of guests.values()) sender.push({ t: 'returned' });
      onReturned();
      hostNotice('Devolución completada: cada archivo volvió a su dueño.');
    }
  }

  function startHost(name, capacity) {
    const code = randomCode();
    peer = new Peer(PREFIX + code, peerOptions());
    peer.on('open', () => {
      isHost = true;
      myId = 'host';
      state = {
        code, capacity, status: 'waiting', hostId: myId, returnRequestedBy: null,
        participants: [{ id: myId, name, file: null, submitted: false, returnAccepted: false, connected: true, received: false }],
      };
      show('room');
      render();
    });
    peer.on('connection', (conn) => {
      conn.on('open', () => {
        const id = conn.peer;
        const reject = (m) => { conn.send({ t: 'err', msg: m, fatal: true }); setTimeout(() => conn.close(), 500); };
        let joined = false;
        conn.on('data', (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (!joined) {
            if (msg.t !== 'hello') return;
            if (state.status !== 'waiting') return reject('Esa sala ya empezó su intercambio.');
            if (state.participants.length >= state.capacity) return reject('La sala está llena.');
            joined = true;
            guests.set(id, { conn, sender: new Sender(conn) });
            const n = cleanName(msg.name);
            state.participants.push({ id, name: n, file: null, submitted: false, returnAccepted: false, connected: true, received: false });
            guests.get(id).sender.push({ t: 'welcome', you: id });
            guests.get(id).sender.push({ t: 'chatHistory', entries: chatLog.slice(-CHAT_HISTORY) });
            hostNotice(`${n} se unió a la sala.`, id);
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
            hostNotice(kickedIds.delete(id) ? `${p.name} fue expulsado por el anfitrión.` : `${p.name} salió de la sala.`);
          } else {
            p.connected = false;
            hostNotice(`${p.name} se desconectó.`);
          }
          hostBroadcast();
        });
      });
    });
    peer.on('error', (err) => {
      if (err.type === 'unavailable-id') { peer.destroy(); return startHost(name, capacity); }
      if (!state) { failHome('No se pudo crear la sala: ' + peerErrorText(err)); }
      else toast('Error de conexión: ' + peerErrorText(err));
    });
    peer.on('disconnected', () => { if (peer && !peer.destroyed) peer.reconnect(); });
  }

  // ======================================================================
  // INVITADO
  // ======================================================================
  function startGuest(name, code) {
    peer = new Peer(peerOptions());
    let welcomed = false;
    const timeout = setTimeout(() => {
      if (!welcomed) { failHome('No se pudo conectar con la sala. Revisa el código.'); }
    }, 15000);
    peer.on('open', () => {
      hostConn = peer.connect(PREFIX + code, { reliable: true });
      hostSender = new Sender(hostConn);
      hostConn.on('open', () => hostSender.push({ t: 'hello', name }));
      hostConn.on('data', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.t) {
          case 'welcome': welcomed = true; clearTimeout(timeout); myId = msg.you; show('room'); break;
          case 'state': state = msg.state; render(); break;
          case 'notice': toast(msg.msg); break;
          case 'err':
            if (msg.fatal) { clearTimeout(timeout); failHome(msg.msg); }
            else toast(msg.msg);
            break;
          case 'send': streamMyFile([hostSender]); break;
          case 'fs': case 'fc': case 'fe': onFileMessage(msg); break;
          case 'returned': onReturned(); break;
          case 'chat': addChatEntry(msg.entry); break;
          case 'chatHistory': (Array.isArray(msg.entries) ? msg.entries : []).forEach((e) => addChatEntry(e, true)); break;
          case 'typing': setTyping(Array.isArray(msg.ids) ? msg.ids : []); break;
          case 'kicked': failHome('El anfitrión te expulsó de la sala.'); break;
        }
      });
      hostConn.on('close', () => {
        if (!state) return;
        if (state.status === 'traded' || state.status === 'returned') {
          toast('El anfitrión cerró la sala. Tus descargas siguen disponibles mientras no cierres esta pestaña.');
          state.hostGone = true;
          render();
        } else {
          failHome('El anfitrión salió o se desconectó. La sala se cerró.');
        }
      });
    });
    peer.on('error', (err) => {
      if (welcomed) return toast('Error de conexión: ' + peerErrorText(err));
      clearTimeout(timeout);
      failHome(err.type === 'peer-unavailable' ? 'Código no válido o la sala ya no existe.' : 'No se pudo conectar: ' + peerErrorText(err));
    });
  }

  function failHome(msg) {
    resetAll(); show('home'); busy(false);
    $('home-error').textContent = msg;
  }

  function peerErrorText(err) {
    const map = {
      'browser-incompatible': 'tu navegador no es compatible.',
      network: 'sin conexión con el servidor de enlace.',
      'server-error': 'el servidor de enlace no responde.',
      'socket-error': 'el servidor de enlace no responde.',
      'peer-unavailable': 'la otra persona no está disponible.',
    };
    return map[err.type] || err.message || String(err);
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
    if (msg.owner === myId) return;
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
      received[msg.owner] = { name: f.name, size: blob.size, url: URL.createObjectURL(blob) };
      delete incoming[msg.owner];
      const expected = state.participants.length - 1;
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
    render();
  }

  // ======================================================================
  // Interfaz
  // ======================================================================
  $('name').value = localStorage.getItem('tradeos-name') || '';
  const q = new URLSearchParams(location.search);
  if (q.get('code')) $('code').value = q.get('code').toUpperCase();

  function getName() {
    const n = $('name').value.trim();
    if (!n) { $('home-error').textContent = 'Escribe tu nombre primero.'; $('name').focus(); return null; }
    localStorage.setItem('tradeos-name', n);
    $('home-error').textContent = '';
    return cleanName(n);
  }
  function busy(on) {
    $('btn-create').disabled = on; $('btn-join').disabled = on;
    if (on) $('home-error').textContent = 'Conectando…';
  }
  $('btn-create').onclick = () => {
    const name = getName(); if (!name) return;
    if (typeof Peer === 'undefined') { $('home-error').textContent = 'No se pudo cargar la librería de conexión.'; return; }
    busy(true); startHost(name, Math.min(8, Math.max(2, parseInt($('capacity').value, 10) || 2)));
  };
  $('btn-join').onclick = () => {
    const name = getName(); if (!name) return;
    const code = $('code').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) { $('home-error').textContent = 'El código tiene 6 caracteres.'; return; }
    busy(true); startGuest(name, code);
  };
  $('code').addEventListener('keydown', (e) => e.key === 'Enter' && $('btn-join').click());

  $('btn-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(state.code); toast('Código copiado'); }
    catch { toast(state.code); }
  };
  $('btn-leave').onclick = () => {
    const warn = isHost ? '¿Salir? Eres el anfitrión: la sala se cerrará para todos.' : '¿Salir de la sala?';
    if (!confirm(warn)) return;
    failHome('');
  };
  $('btn-send').onclick = () => {
    if (!confirm('Una vez enviado no podrás cancelarlo ni cambiar el archivo. ¿Enviar?')) return;
    action({ t: 'submit' });
  };
  $('btn-request-return').onclick = () => action({ t: 'reqReturn' });
  $('btn-accept-return').onclick = () => action({ t: 'accReturn' });
  $('btn-decline-return').onclick = () => action({ t: 'decReturn' });

  const drop = $('drop');
  const canEditFile = () => state && state.status === 'waiting' && !me().submitted;
  drop.onclick = (e) => { if (e.target.closest('a')) return; if (canEditFile()) $('file').click(); };
  drop.onkeydown = (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), drop.click());
  $('file').onchange = (e) => { if (e.target.files[0]) pickFile(e.target.files[0]); e.target.value = ''; };
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); if (canEditFile()) drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    if (canEditFile() && e.dataTransfer.files[0]) pickFile(e.dataTransfer.files[0]);
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  window.addEventListener('beforeunload', (e) => { if (state) { e.preventDefault(); e.returnValue = ''; } });

  function pickFile(file) {
    if (!canEditFile()) return;
    myFile = file;
    // Solo se comparte el NOMBRE y el tamaño; el contenido no sale hasta el tradeo.
    action({ t: 'meta', file: { name: file.name, size: file.size } });
  }

  let ownUrl = null, ownUrlFile = null;
  function myFileUrl() {
    if (ownUrlFile !== myFile) { if (ownUrl) URL.revokeObjectURL(ownUrl); ownUrl = URL.createObjectURL(myFile); ownUrlFile = myFile; }
    return ownUrl;
  }

  function fileIcon(name, small) {
    const ext = (String(name).match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
    const kind = ['zip', 'rar', '7z', 'mcpack', 'mcworld', 'mrpack'].includes(ext) ? 'zip'
      : ext === 'jar' ? 'jar'
      : ['json', 'mcmeta', 'yml', 'yaml', 'toml', 'txt', 'cfg', 'properties'].includes(ext) ? 'json'
      : ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) ? 'img' : '';
    const label = esc((ext || 'file').slice(0, 4).toUpperCase());
    return `<span class="ficon ${kind}${small ? ' sm' : ''}" aria-hidden="true">${label}</span>`;
  }

  // ======================================================================
  // Chat (interfaz)
  // ======================================================================
  const chatEl = $('chat');
  const chatLogEl = $('chat-log');
  const chatInput = $('chat-input');
  const baseTitle = document.title;
  const wideChat = window.matchMedia('(min-width: 980px)');
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
  const chatVisible = () => !document.hidden && (wideChat.matches || chatEl.classList.contains('open'));

  function addChatEntry(e, fromHistory) {
    if (!e || typeof e !== 'object') return;
    const ts = Number(e.ts) || Date.now();
    const li = document.createElement('li');
    if (e.kind === 'sys') {
      li.className = 'chat-sys';
      li.textContent = String(e.text || '');
    } else {
      const mine = e.from === myId;
      const prev = lastChatEntry;
      const grouped = prev && prev.kind === 'msg' && prev.from === e.from && ts - prev.ts < 120000;
      li.className = 'chat-msg' + (mine ? ' mine' : '') + (grouped ? ' grouped' : '');
      li.innerHTML = (grouped ? '' : `<div class="chat-meta"><span class="chat-avatar" style="background:${avatarColor(String(e.from || '?'))}">${esc(String(e.name || '?').charAt(0))}</span><b>${mine ? 'Tú' : esc(e.name || 'Jugador')}</b><time>${fmtTime(ts)}</time></div>`) +
        `<div class="chat-bubble">${esc(e.text || '')}</div>`;
    }
    lastChatEntry = { kind: e.kind, from: e.from, ts };
    const nearBottom = chatLogEl.scrollHeight - chatLogEl.scrollTop - chatLogEl.clientHeight < 80;
    chatLogEl.appendChild(li);
    while (chatLogEl.children.length > 300) chatLogEl.firstChild.remove();
    if (nearBottom || e.from === myId || fromHistory) chatLogEl.scrollTop = chatLogEl.scrollHeight;
    if (!fromHistory && e.kind === 'msg' && e.from !== myId && !chatVisible()) { unread++; updateUnread(); }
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

  function setTyping(ids) {
    if (!state) return;
    const names = ids.filter((id) => id !== myId).map((id) => (state.participants.find((p) => p.id === id) || {}).name).filter(Boolean);
    const el = $('chat-typing');
    el.innerHTML = !names.length ? '' :
      `<span class="dots"><i></i><i></i><i></i></span>${names.length === 1 ? `${esc(names[0])} está escribiendo…` : names.length === 2 ? `${esc(names[0])} y ${esc(names[1])} están escribiendo…` : 'Varias personas están escribiendo…'}`;
  }
  function resetChatUI() {
    chatLogEl.innerHTML = ''; lastChatEntry = null; unread = 0; updateUnread();
    $('chat-typing').innerHTML = ''; chatInput.value = ''; typingOn = false;
    chatEl.classList.remove('open'); document.body.classList.remove('chat-open');
  }

  let typingOn = false, typingSentAt = 0;
  function sendTyping(on) {
    typingOn = on; typingSentAt = Date.now();
    if (isHost) hostTyping(myId, on);
    else if (hostSender) hostSender.push({ t: 'typing', on });
  }
  chatInput.addEventListener('input', () => {
    if (!state) return;
    const has = chatInput.value.trim().length > 0;
    if (has && (!typingOn || Date.now() - typingSentAt > 3000)) sendTyping(true);
    else if (!has && typingOn) sendTyping(false);
  });
  chatInput.addEventListener('blur', () => { if (typingOn) sendTyping(false); });
  $('chat-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = cleanText(chatInput.value);
    if (!text || !state) return;
    if (isHost) hostSay(myId, text);
    else if (hostSender) hostSender.push({ t: 'say', text });
    typingOn = false;
    chatInput.value = '';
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
  $('chat-fab').onclick = () => {
    chatEl.classList.add('open'); document.body.classList.add('chat-open');
    chatLogEl.scrollTop = chatLogEl.scrollHeight;
    clearUnread();
    setTimeout(() => chatInput.focus(), 50);
  };
  $('chat-close').onclick = () => { chatEl.classList.remove('open'); document.body.classList.remove('chat-open'); };
  $('people').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-kick]');
    if (!b || !state) return;
    const p = state.participants.find((x) => x.id === b.dataset.kick);
    if (p && confirm(`¿Expulsar a ${p.name} de la sala?`)) hostKick(p.id);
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
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Preparando…';
    try {
      const zip = await makeZip(await Promise.all(files.map(async (f) => ({ name: f.name, blob: await (await fetch(f.url)).blob() }))));
      const url = URL.createObjectURL(zip);
      triggerDownload(url, `tradeo-${state.code}.zip`);
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      console.error(e);
      toast('No se pudo crear el .zip. Descarga los archivos uno por uno.');
    } finally {
      btn.disabled = false; btn.textContent = label;
    }
  };

  function renderSteps(all) {
    const full = all.length >= state.capacity;
    const active = state.status === 'waiting' ? (full ? 2 : 1) : state.status === 'trading' ? 3 : 5;
    document.querySelectorAll('#steps li').forEach((li) => {
      const n = Number(li.dataset.step);
      li.classList.toggle('done', n < active);
      li.classList.toggle('active', n === active);
    });
  }

  const me = () => state.participants.find((p) => p.id === myId) || { file: null, submitted: false };

  function tradeProgress() {
    let got = 0, total = 0;
    for (const p of state.participants) {
      if (p.id === myId || !p.file) continue;
      total += p.file.size;
      if (received[p.id]) got += p.file.size;
      else if (incoming[p.id]) got += incoming[p.id].got;
    }
    total += sendTotal; got += sentBytes;
    return total ? got / total : 1;
  }
  function renderProgress() {
    if (!state) return;
    const on = state.status === 'trading';
    $('trade-progress').classList.toggle('hidden', !on);
    if (on) {
      const pct = Math.round(tradeProgress() * 100);
      $('trade-progress-bar').style.width = pct + '%';
      $('status').textContent = `Intercambiando archivos… ${pct}%. No cierres la pestaña.`;
    }
  }

  function render() {
    if (!state || !myId) return;
    busy(false); $('home-error').textContent = '';
    const my = me();
    const all = state.participants;
    const sent = all.filter((p) => p.submitted).length;
    $('room-code').innerHTML = [...state.code].map((c) => `<span>${esc(c)}</span>`).join('');
    $('room-code').setAttribute('aria-label', state.code);
    $('count').textContent = `(${all.length}/${state.capacity})`;

    const st = $('status');
    st.className = 'status';
    if (state.status === 'waiting') {
      if (!my.submitted) {
        st.classList.add('warn');
        st.textContent = my.file ? 'Pulsa "Enviar" cuando estés listo.' : 'Adjunta tu archivo y pulsa "Enviar".';
        if (all.length < state.capacity) st.textContent += ` Faltan jugadores (${all.length}/${state.capacity}): comparte el código ${state.code}.`;
      } else if (all.length < state.capacity) {
        st.classList.add('info');
        st.textContent = `Enviaste tu archivo. Esperando jugadores… (${all.length}/${state.capacity}). Comparte el código ${state.code}.`;
      } else {
        st.classList.add('info');
        st.textContent = `Enviaste tu archivo. Esperando a los demás… (${sent}/${state.capacity} listos)`;
      }
    } else if (state.status === 'trading') {
      st.classList.add('info');
    } else if (state.status === 'traded') {
      st.classList.add('ok');
      st.textContent = '¡Intercambio completado! Descarga los archivos que recibiste.';
    } else {
      st.classList.add('info');
      st.textContent = 'Devolución completada: cada archivo volvió a su dueño.';
    }
    if (state.hostGone) st.textContent += ' (El anfitrión cerró la sala.)';
    renderProgress();
    renderSteps(all);

    // Panel "Descargar todo"
    const got = all.filter((p) => p.id !== myId && received[p.id]);
    const showDl = state.status === 'traded' && got.length > 0;
    $('download-panel').classList.toggle('hidden', !showDl);
    if (showDl) {
      const total = got.reduce((n, p) => n + received[p.id].size, 0);
      $('download-summary').textContent = `${got.length} archivo${got.length > 1 ? 's' : ''} de ${got.map((p) => p.name).join(', ')} · ${fmtSize(total)}` +
        (got.length > 1 ? '. Se descargan juntos en un .zip, o uno por uno más abajo.' : '.');
      $('btn-download-all').textContent = got.length > 1 ? 'Descargar todo' : 'Descargar';
    }

    // Mi archivo
    const locked = state.status !== 'waiting' || my.submitted;
    drop.classList.toggle('locked', locked);
    $('progress').classList.add('hidden');
    if (my.file) {
      const ownDl = state.status === 'returned' && myFile
        ? `<div><a class="dl" download="${esc(cleanFile(myFile.name))}" href="${myFileUrl()}">⬇ Descargar mi archivo devuelto</a></div>` : '';
      $('drop-text').innerHTML = `<div class="file-card">${fileIcon(my.file.name)}<div><div class="fname">${esc(my.file.name)}</div><div class="muted">${fmtSize(my.file.size)}${locked ? (my.submitted && state.status === 'waiting' ? ' · enviado 🔒' : '') : ' · haz clic o suelta otro para cambiarlo'}</div>${ownDl}</div></div>`;
    } else {
      $('drop-text').innerHTML = '<div class="drop-empty"><span class="big-ico"><svg viewBox="0 0 24 24"><path d="M12 15V3M7 8l5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" /></svg></span>Suelta tu archivo aquí o <u>haz clic para elegirlo</u><div class="muted">.zip, .jar, .json o cualquier otro</div></div>';
    }
    $('btn-send').classList.toggle('hidden', state.status !== 'waiting' || my.submitted);
    $('btn-send').disabled = !my.file;
    $('send-note').classList.toggle('hidden', state.status !== 'waiting');

    // Participantes
    const items = all.map((p) => {
      const isMe = p.id === myId;
      let tag;
      if (state.status === 'waiting') tag = p.submitted ? '<span class="tag ok">Enviado 🔒</span>' : '<span class="tag wait">Esperando</span>';
      else if (state.status === 'trading') tag = p.received ? '<span class="tag ok">Recibido</span>' : '<span class="tag wait">Transfiriendo…</span>';
      else if (state.status === 'traded' && state.returnRequestedBy) tag = p.returnAccepted ? '<span class="tag gold">Acepta devolución</span>' : '<span class="tag wait">Pendiente</span>';
      else if (state.status === 'traded') tag = '<span class="tag ok">Intercambiado</span>';
      else tag = '<span class="tag gold">Devuelto</span>';
      const off = p.connected ? '' : '<span class="tag off">Desconectado</span>';
      const fileTxt = p.file ? `${fileIcon(p.file.name, true)}<span><b>${esc(p.file.name)}</b> · ${fmtSize(p.file.size)}</span>` : 'Sin archivo todavía';
      const r = received[p.id];
      const kick = isHost && !isMe && state.status === 'waiting' ? `<button class="kick" data-kick="${esc(p.id)}" title="Expulsar de la sala">Expulsar</button>` : '';
      const dl = !isMe && r && state.status === 'traded' ? `<a class="dl" download="${esc(r.name)}" href="${r.url}">⬇ Descargar</a>` : '';
      return `<li class="person${isMe ? ' me' : ''}">
        <div class="avatar" style="background:${avatarColor(p.id)}">${esc(p.name.charAt(0))}</div>
        <div><div class="pname">${esc(p.name)}${isMe ? ' <span class="muted">(tú)</span>' : ''}${p.id === state.hostId ? ' <span class="muted">· anfitrión</span>' : ''}</div>
        <div class="pfile">${fileTxt}</div></div>
        <div class="right">${tag}${off}${dl}${kick}</div>
      </li>`;
    });
    for (let i = all.length; i < state.capacity; i++) {
      items.push('<li class="person slot-empty"><div class="avatar"></div><div class="muted">Espacio libre…</div><div></div></li>');
    }
    $('people').innerHTML = items.join('');
    $('chat-online').textContent = `${all.filter((p) => p.connected).length} en la sala`;

    // Devolución
    $('return-panel').classList.toggle('hidden', state.status !== 'traded' && state.status !== 'returned');
    const req = state.returnRequestedBy && all.find((p) => p.id === state.returnRequestedBy);
    const pending = state.status === 'traded' && !!state.returnRequestedBy;
    const canAct = !state.hostGone;
    $('btn-request-return').classList.toggle('hidden', state.status !== 'traded' || pending || !canAct);
    $('btn-accept-return').classList.toggle('hidden', !pending || my.returnAccepted || !canAct);
    $('btn-decline-return').classList.toggle('hidden', !pending || !canAct);
    $('btn-decline-return').textContent = pending && state.returnRequestedBy === myId ? 'Cancelar petición' : 'Rechazar';
    if (state.status === 'returned') {
      $('return-text').textContent = 'Todos aceptaron. Los archivos de los demás se borraron de tu navegador; tu archivo vuelve a ser solo tuyo.';
    } else if (pending) {
      const acc = all.filter((p) => p.returnAccepted).length;
      $('return-text').textContent = `${req ? req.name : 'Alguien'} pidió una devolución. Aceptaron ${acc}/${all.length}. Cuando todos acepten, cada archivo vuelve a su dueño.`;
    } else {
      $('return-text').textContent = '¿Quieres deshacer el intercambio? Pide una devolución; si todos aceptan, cada archivo vuelve a su dueño.';
    }
  }
})();
