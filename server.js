// Tradeos Minecraft by EventsMC
// Servidor de intercambio de archivos entre 2 o más personas.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const multer = require('multer');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB || 100);
const MIN_PEOPLE = 2;
const MAX_PEOPLE = 8;
const ROOM_TTL_MS = 3 * 60 * 60 * 1000; // salas inactivas se borran a las 3 h
const UPLOAD_DIR = path.join(__dirname, 'uploads');

fs.rmSync(UPLOAD_DIR, { recursive: true, force: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const app = express();
const server = http.createServer(app);
const io = new Server(server);

/** @type {Map<string, any>} */
const rooms = new Map();

// ---------- utilidades ----------
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  let code;
  do {
    code = Array.from(crypto.randomBytes(6), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
  } while (rooms.has(code));
  return code;
}
const newId = () => crypto.randomBytes(8).toString('hex');
const newToken = () => crypto.randomBytes(24).toString('hex');

function cleanName(name) {
  return String(name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 24) || 'Jugador';
}

function findByToken(room, token) {
  if (!room || !token) return null;
  for (const p of room.participants.values()) if (p.token === token) return p;
  return null;
}

function deleteFile(p) {
  if (p.file) fs.rm(p.file.path, { force: true }, () => {});
  p.file = null;
}

function destroyRoom(room) {
  for (const p of room.participants.values()) deleteFile(p);
  rooms.delete(room.code);
}

/** Puede `viewer` descargar el archivo de `owner`? */
function canDownload(room, viewer, owner) {
  if (!owner.file) return false;
  if (viewer.id === owner.id) return true; // tu archivo siempre es tuyo
  return room.status === 'traded'; // los demás solo tras el intercambio y sin devolución
}

// Estado personalizado: cada persona solo ve NOMBRES de archivos ajenos.
function viewFor(room, viewer) {
  return {
    code: room.code,
    capacity: room.capacity,
    status: room.status, // waiting | traded | returned
    you: viewer.id,
    hostId: room.hostId,
    returnRequestedBy: room.returnRequestedBy,
    participants: [...room.participants.values()].map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      submitted: p.submitted,
      returnAccepted: p.returnAccepted,
      file: p.file ? { name: p.file.name, size: p.file.size } : null,
      downloadable: canDownload(room, viewer, p),
    })),
  };
}

function broadcast(room) {
  room.lastActivity = Date.now();
  for (const p of room.participants.values()) {
    if (p.socketId) io.to(p.socketId).emit('state', viewFor(room, p));
  }
}

function notify(room, text, exceptId) {
  for (const p of room.participants.values()) {
    if (p.socketId && p.id !== exceptId) io.to(p.socketId).emit('notice', text);
  }
}

// Si la sala está llena y todos enviaron, se intercambian todos a la vez.
function tryTrade(room) {
  if (room.status !== 'waiting') return;
  const list = [...room.participants.values()];
  if (list.length !== room.capacity) return;
  if (!list.every((p) => p.submitted && p.file)) return;
  room.status = 'traded';
  room.tradedAt = Date.now();
  notify(room, '¡Intercambio completado! Ya puedes descargar los archivos de los demás.');
}

// ---------- HTTP ----------
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, _file, cb) => cb(null, newId() + '.bin'),
  }),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 },
});

app.post('/api/upload', (req, res) => {
  const room = rooms.get(String(req.get('x-room') || '').toUpperCase());
  const p = findByToken(room, req.get('x-token'));
  if (!p) return res.status(403).json({ error: 'Sala o sesión no válida.' });
  if (room.status !== 'waiting') return res.status(409).json({ error: 'El intercambio ya se realizó.' });
  if (p.submitted) return res.status(409).json({ error: 'Cancela el envío antes de cambiar el archivo.' });

  upload.single('file')(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `El archivo supera ${MAX_FILE_MB} MB.` : 'Error al subir el archivo.';
      return res.status(400).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: 'No se recibió ningún archivo.' });
    // La sala pudo cambiar mientras se subía.
    if (!rooms.has(room.code) || !room.participants.has(p.id) || room.status !== 'waiting' || p.submitted) {
      fs.rm(req.file.path, { force: true }, () => {});
      return res.status(409).json({ error: 'La sala cambió durante la subida.' });
    }
    deleteFile(p);
    const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8').replace(/[\/\\\u0000-\u001f]/g, '_').slice(0, 200);
    p.file = { name, size: req.file.size, path: req.file.path };
    broadcast(room);
    res.json({ ok: true });
  });
});

app.get('/api/download/:code/:ownerId', (req, res) => {
  const room = rooms.get(String(req.params.code).toUpperCase());
  const viewer = findByToken(room, req.query.token);
  const owner = room && room.participants.get(req.params.ownerId);
  if (!viewer || !owner) return res.status(404).send('No encontrado.');
  if (!canDownload(room, viewer, owner)) return res.status(403).send('No tienes permiso para descargar este archivo.');
  res.download(owner.file.path, owner.file.name);
});

// ---------- Socket.IO ----------
io.on('connection', (socket) => {
  let room = null;
  let me = null;

  const fail = (cb, error) => typeof cb === 'function' && cb({ error });
  const attach = (r, p, cb) => {
    if (p.socketId && p.socketId !== socket.id) io.to(p.socketId).emit('kicked', 'Sesión abierta en otra pestaña.');
    room = r; me = p;
    p.socketId = socket.id;
    p.connected = true;
    if (typeof cb === 'function') cb({ code: r.code, token: p.token });
    broadcast(r);
  };
  const guard = (fn) => (data, cb) => {
    if (!room || !me || me.socketId !== socket.id || !rooms.has(room.code)) return fail(cb, 'No estás en una sala.');
    fn(data || {}, cb);
    broadcast(room);
  };

  socket.on('create', (data = {}, cb) => {
    if (room) return fail(cb, 'Ya estás en una sala.');
    const capacity = Math.min(MAX_PEOPLE, Math.max(MIN_PEOPLE, parseInt(data.capacity, 10) || 2));
    const host = { id: newId(), token: newToken(), name: cleanName(data.name), file: null, submitted: false, returnAccepted: false };
    const r = {
      code: newCode(), capacity, status: 'waiting', hostId: host.id,
      participants: new Map([[host.id, host]]), returnRequestedBy: null,
      createdAt: Date.now(), lastActivity: Date.now(),
    };
    rooms.set(r.code, r);
    attach(r, host, cb);
  });

  socket.on('join', (data = {}, cb) => {
    if (room) return fail(cb, 'Ya estás en una sala.');
    const r = rooms.get(String(data.code || '').trim().toUpperCase());
    if (!r) return fail(cb, 'Código no válido o la sala ya no existe.');
    if (r.status !== 'waiting') return fail(cb, 'Esa sala ya completó su intercambio.');
    if (r.participants.size >= r.capacity) return fail(cb, 'La sala está llena.');
    const p = { id: newId(), token: newToken(), name: cleanName(data.name), file: null, submitted: false, returnAccepted: false };
    r.participants.set(p.id, p);
    notify(r, `${p.name} se unió a la sala.`);
    attach(r, p, cb);
  });

  socket.on('resume', (data = {}, cb) => {
    if (room) return fail(cb, 'Ya estás en una sala.');
    const r = rooms.get(String(data.code || '').toUpperCase());
    const p = findByToken(r, data.token);
    if (!p) return fail(cb, 'La sesión expiró.');
    attach(r, p, cb);
  });

  socket.on('submit', guard((_d, cb) => {
    if (room.status !== 'waiting') return fail(cb, 'El intercambio ya se realizó.');
    if (!me.file) return fail(cb, 'Primero adjunta un archivo.');
    me.submitted = true;
    tryTrade(room);
    cb && cb({ ok: true });
  }));

  socket.on('unsubmit', guard((_d, cb) => {
    if (room.status !== 'waiting') return fail(cb, 'El intercambio ya se realizó.');
    me.submitted = false;
    cb && cb({ ok: true });
  }));

  socket.on('requestReturn', guard((_d, cb) => {
    if (room.status !== 'traded') return fail(cb, 'No hay un intercambio que devolver.');
    if (room.returnRequestedBy) return fail(cb, 'Ya hay una devolución pendiente.');
    room.returnRequestedBy = me.id;
    for (const p of room.participants.values()) p.returnAccepted = p.id === me.id;
    notify(room, `${me.name} pidió una devolución.`, me.id);
    cb && cb({ ok: true });
  }));

  socket.on('acceptReturn', guard((_d, cb) => {
    if (room.status !== 'traded' || !room.returnRequestedBy) return fail(cb, 'No hay devolución pendiente.');
    me.returnAccepted = true;
    if ([...room.participants.values()].every((p) => p.returnAccepted)) {
      room.status = 'returned';
      notify(room, 'Devolución completada: cada archivo volvió a su dueño.');
    }
    cb && cb({ ok: true });
  }));

  socket.on('declineReturn', guard((_d, cb) => {
    if (room.status !== 'traded' || !room.returnRequestedBy) return fail(cb, 'No hay devolución pendiente.');
    const wasMine = room.returnRequestedBy === me.id;
    room.returnRequestedBy = null;
    for (const p of room.participants.values()) p.returnAccepted = false;
    notify(room, wasMine ? `${me.name} canceló la devolución.` : `${me.name} rechazó la devolución.`, me.id);
    cb && cb({ ok: true });
  }));

  socket.on('leave', (_d, cb) => {
    if (room && me) {
      const r = room;
      if (r.status === 'waiting') {
        deleteFile(me);
        r.participants.delete(me.id);
        if (r.hostId === me.id) r.hostId = r.participants.keys().next().value || null;
        notify(r, `${me.name} salió de la sala.`);
        if (r.participants.size === 0) destroyRoom(r);
        else broadcast(r);
      } else {
        me.socketId = null;
        me.connected = false;
        broadcast(r);
      }
    }
    room = null; me = null;
    typeof cb === 'function' && cb({ ok: true });
  });

  socket.on('disconnect', () => {
    if (me && me.socketId === socket.id) {
      me.socketId = null;
      me.connected = false;
      if (rooms.has(room.code)) broadcast(room);
    }
  });
});

// Limpieza de salas inactivas
setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) {
    const anyone = [...r.participants.values()].some((p) => p.connected);
    if (!anyone && now - r.lastActivity > ROOM_TTL_MS) destroyRoom(r);
  }
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => console.log(`Tradeos Minecraft by EventsMC → http://localhost:${PORT}`));
