(() => {
  const $ = (id) => document.getElementById(id);
  const socket = io();
  const SESSION_KEY = 'tradeos-session';
  let state = null;
  let uploading = false;

  // ---------- utilidades ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
  }
  const session = {
    get: () => { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY)); } catch { return null; } },
    set: (v) => sessionStorage.setItem(SESSION_KEY, JSON.stringify(v)),
    clear: () => sessionStorage.removeItem(SESSION_KEY),
  };
  function emit(event, data) {
    return new Promise((resolve) => socket.emit(event, data, (res) => {
      if (res && res.error) toast(res.error);
      resolve(res || {});
    }));
  }
  function avatarColor(id) {
    let h = 0;
    for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
    return `hsl(${h} 55% 45%)`;
  }
  function show(screen) {
    $('home').classList.toggle('hidden', screen !== 'home');
    $('room').classList.toggle('hidden', screen !== 'room');
  }

  // ---------- inicio ----------
  $('name').value = localStorage.getItem('tradeos-name') || '';
  const params = new URLSearchParams(location.search);
  if (params.get('code')) $('code').value = params.get('code').toUpperCase();

  function getName() {
    const n = $('name').value.trim();
    if (!n) { $('home-error').textContent = 'Escribe tu nombre primero.'; $('name').focus(); return null; }
    localStorage.setItem('tradeos-name', n);
    $('home-error').textContent = '';
    return n;
  }
  function enter(res) {
    if (res.error) { $('home-error').textContent = res.error; return; }
    session.set({ code: res.code, token: res.token });
    history.replaceState(null, '', location.pathname);
    show('room');
  }
  $('btn-create').onclick = async () => {
    const name = getName(); if (!name) return;
    enter(await emit('create', { name, capacity: $('capacity').value }));
  };
  $('btn-join').onclick = async () => {
    const name = getName(); if (!name) return;
    const code = $('code').value.trim().toUpperCase();
    if (code.length < 6) { $('home-error').textContent = 'El código tiene 6 caracteres.'; return; }
    enter(await emit('join', { name, code }));
  };
  $('code').addEventListener('keydown', (e) => e.key === 'Enter' && $('btn-join').click());

  // ---------- sala ----------
  $('btn-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(state.code); toast('Código copiado'); }
    catch { toast(state.code); }
  };
  $('btn-leave').onclick = async () => {
    if (state && state.status === 'waiting' && !confirm('¿Salir de la sala? Tu archivo se borrará.')) return;
    await emit('leave');
    session.clear(); state = null; show('home');
  };
  $('btn-send').onclick = () => emit('submit');
  $('btn-unsend').onclick = () => emit('unsubmit');
  $('btn-request-return').onclick = () => emit('requestReturn');
  $('btn-accept-return').onclick = () => emit('acceptReturn');
  $('btn-decline-return').onclick = () => emit('declineReturn');

  // Soltar / elegir archivo
  const drop = $('drop');
  const canEditFile = () => state && state.status === 'waiting' && !me().submitted && !uploading;
  drop.onclick = () => canEditFile() && $('file').click();
  drop.onkeydown = (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), drop.click());
  $('file').onchange = (e) => { if (e.target.files[0]) uploadFile(e.target.files[0]); e.target.value = ''; };
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); if (canEditFile()) drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    if (!canEditFile()) return;
    const f = e.dataTransfer.files[0];
    if (f) uploadFile(f);
  });
  // Evita que el navegador abra el archivo si se suelta fuera de la zona
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  function uploadFile(file) {
    const s = session.get(); if (!s) return;
    uploading = true; render();
    const xhr = new XMLHttpRequest();
    const fd = new FormData();
    fd.append('file', file, file.name);
    xhr.open('POST', '/api/upload');
    xhr.setRequestHeader('x-room', s.code);
    xhr.setRequestHeader('x-token', s.token);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) $('progress-bar').style.width = `${(e.loaded / e.total) * 100}%`; };
    xhr.onloadend = () => {
      uploading = false;
      $('progress-bar').style.width = '0';
      if (xhr.status !== 200) {
        let msg = 'Error al subir el archivo.';
        try { msg = JSON.parse(xhr.responseText).error || msg; } catch {}
        toast(msg);
      }
      render();
    };
    xhr.send(fd);
  }

  const me = () => state.participants.find((p) => p.id === state.you);

  function downloadUrl(ownerId) {
    const s = session.get();
    return `/api/download/${encodeURIComponent(s.code)}/${encodeURIComponent(ownerId)}?token=${encodeURIComponent(s.token)}`;
  }

  function render() {
    if (!state) return;
    const my = me();
    const all = state.participants;
    const sent = all.filter((p) => p.submitted).length;
    $('room-code').textContent = state.code;
    $('count').textContent = `(${all.length}/${state.capacity})`;

    // Estado general
    const st = $('status');
    st.className = 'status';
    if (state.status === 'waiting') {
      if (all.length < state.capacity) {
        st.classList.add('info');
        st.textContent = `Esperando jugadores… (${all.length}/${state.capacity}). Comparte el código ${state.code}.`;
      } else if (!my.submitted) {
        st.classList.add('warn');
        st.textContent = my.file ? 'Pulsa "Enviar" cuando estés listo.' : 'Adjunta tu archivo y pulsa "Enviar".';
      } else {
        st.classList.add('warn');
        st.textContent = `Enviaste tu archivo. Esperando a los demás… (${sent}/${state.capacity} listos)`;
      }
    } else if (state.status === 'traded') {
      st.classList.add('ok');
      st.textContent = '¡Intercambio completado! Descarga los archivos que recibiste.';
    } else {
      st.classList.add('info');
      st.textContent = 'Devolución completada: cada archivo volvió a su dueño.';
    }

    // Mi archivo
    const locked = state.status !== 'waiting' || my.submitted;
    drop.classList.toggle('locked', locked);
    $('progress').classList.toggle('hidden', !uploading);
    if (uploading) $('drop-text').textContent = 'Subiendo…';
    else if (my.file) {
      $('drop-text').innerHTML = `<div class="fname">${esc(my.file.name)}</div><div class="muted">${fmtSize(my.file.size)}${locked ? '' : ' · haz clic o suelta otro para cambiarlo'}</div>` +
        (state.status === 'returned' ? `<div><a class="dl" href="${downloadUrl(my.id)}">⬇ Descargar mi archivo devuelto</a></div>` : '');
    } else {
      $('drop-text').innerHTML = 'Suelta tu archivo aquí o <u>haz clic para elegirlo</u>';
    }
    $('btn-send').classList.toggle('hidden', state.status !== 'waiting' || my.submitted);
    $('btn-send').disabled = !my.file || uploading;
    $('btn-unsend').classList.toggle('hidden', state.status !== 'waiting' || !my.submitted);

    // Participantes
    const items = all.map((p) => {
      const isMe = p.id === my.id;
      let tag;
      if (state.status === 'waiting') tag = p.submitted ? '<span class="tag ok">Listo ✔</span>' : '<span class="tag wait">Esperando</span>';
      else if (state.status === 'traded' && state.returnRequestedBy) tag = p.returnAccepted ? '<span class="tag gold">Acepta devolución</span>' : '<span class="tag wait">Pendiente</span>';
      else if (state.status === 'traded') tag = '<span class="tag ok">Enviado</span>';
      else tag = '<span class="tag gold">Devuelto</span>';
      const off = p.connected ? '' : '<span class="tag off">Desconectado</span>';
      const fileTxt = p.file ? `<b>${esc(p.file.name)}</b> · ${fmtSize(p.file.size)}` : 'Sin archivo todavía';
      const dl = !isMe && p.downloadable ? `<a class="dl" href="${downloadUrl(p.id)}">⬇ Descargar</a>` : '';
      return `<li class="person">
        <div class="avatar" style="background:${avatarColor(p.id)}"></div>
        <div><div class="pname">${esc(p.name)}${isMe ? ' <span class="muted">(tú)</span>' : ''}${p.id === state.hostId ? ' <span class="muted">· anfitrión</span>' : ''}</div>
        <div class="pfile">${fileTxt}</div></div>
        <div class="right">${tag}${off}${dl}</div>
      </li>`;
    });
    for (let i = all.length; i < state.capacity; i++) {
      items.push('<li class="person slot-empty"><div class="avatar" style="background:#333"></div><div class="muted">Espacio libre…</div><div></div></li>');
    }
    $('people').innerHTML = items.join('');

    // Devolución
    const rp = $('return-panel');
    rp.classList.toggle('hidden', state.status === 'waiting');
    const req = state.returnRequestedBy && all.find((p) => p.id === state.returnRequestedBy);
    const pending = state.status === 'traded' && !!state.returnRequestedBy;
    $('btn-request-return').classList.toggle('hidden', state.status !== 'traded' || pending);
    $('btn-accept-return').classList.toggle('hidden', !pending || my.returnAccepted);
    $('btn-decline-return').classList.toggle('hidden', !pending);
    $('btn-decline-return').textContent = pending && state.returnRequestedBy === my.id ? 'Cancelar petición' : 'Rechazar';
    if (state.status === 'returned') {
      $('return-text').textContent = 'Todos aceptaron. Los archivos de los demás ya no están disponibles para ti; tu archivo vuelve a ser solo tuyo.';
    } else if (pending) {
      const acc = all.filter((p) => p.returnAccepted).length;
      $('return-text').textContent = `${req ? req.name : 'Alguien'} pidió una devolución. Aceptaron ${acc}/${all.length}. Cuando todos acepten, cada archivo vuelve a su dueño.`;
    } else {
      $('return-text').textContent = '¿Quieres deshacer el intercambio? Pide una devolución; si todos aceptan, cada archivo vuelve a su dueño.';
    }
  }

  // ---------- socket ----------
  socket.on('state', (s) => { state = s; show('room'); render(); });
  socket.on('notice', toast);
  socket.on('kicked', (msg) => { toast(msg); state = null; socket.disconnect(); show('home'); });
  socket.on('connect', async () => {
    const s = session.get();
    if (!s) return;
    const res = await new Promise((r) => socket.emit('resume', s, r));
    if (res && res.error) { session.clear(); state = null; show('home'); }
  });
})();
