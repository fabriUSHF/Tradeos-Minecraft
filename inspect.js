// Tradeos Minecraft by EventsMC
// Analiza localmente los .zip / .jar / .mrpack recibidos: lista su contenido y
// lee la ficha del mod (Fabric, Quilt, Forge, NeoForge, plugins de Bukkit/Paper,
// modpacks de Modrinth). Todo ocurre en tu navegador; nada se sube a ningún sitio.
(() => {
  const EXEC_INSIDE = /\.(exe|bat|cmd|msi|ps1|vbs|vbe|jse|wsf|scr|com|dll|lnk|reg|hta|sh|apk)$/i;
  const MAX_META = 1024 * 1024; // las fichas de mod son pequeñas

  const u16 = (v, o) => v.getUint16(o, true);
  const u32 = (v, o) => v.getUint32(o, true);
  const read = async (blob, start, end) => new DataView(await blob.slice(start, end).arrayBuffer());

  // Lee el directorio central del ZIP (sin descomprimir nada).
  async function listEntries(blob) {
    const tailLen = Math.min(blob.size, 65557);
    const tail = await read(blob, blob.size - tailLen, blob.size);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (u32(tail, i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('no zip');
    let count = u16(tail, eocd + 10);
    let cdSize = u32(tail, eocd + 12);
    let cdOff = u32(tail, eocd + 16);
    if (cdOff === 0xffffffff || count === 0xffff) {
      // ZIP64
      const loc = eocd - 20;
      if (loc >= 0 && u32(tail, loc) === 0x07064b50) {
        const z64off = Number(tail.getBigUint64(loc + 8, true));
        const z = await read(blob, z64off, z64off + 56);
        count = Number(z.getBigUint64(32, true));
        cdSize = Number(z.getBigUint64(40, true));
        cdOff = Number(z.getBigUint64(48, true));
      }
    }
    const cd = await read(blob, cdOff, cdOff + cdSize);
    const dec = new TextDecoder();
    const out = [];
    let p = 0;
    for (let n = 0; n < count && p + 46 <= cd.byteLength; n++) {
      if (u32(cd, p) !== 0x02014b50) break;
      const method = u16(cd, p + 10);
      let csize = u32(cd, p + 20), size = u32(cd, p + 24);
      const nameLen = u16(cd, p + 28), extraLen = u16(cd, p + 30), commLen = u16(cd, p + 32);
      let offset = u32(cd, p + 42);
      const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));
      // Campos ZIP64 en "extra"
      let e = p + 46 + nameLen;
      const eEnd = e + extraLen;
      while (e + 4 <= eEnd) {
        const id = u16(cd, e), len = u16(cd, e + 2);
        if (id === 0x0001) {
          let q = e + 4;
          if (size === 0xffffffff) { size = Number(cd.getBigUint64(q, true)); q += 8; }
          if (csize === 0xffffffff) { csize = Number(cd.getBigUint64(q, true)); q += 8; }
          if (offset === 0xffffffff) { offset = Number(cd.getBigUint64(q, true)); }
        }
        e += 4 + len;
      }
      out.push({ name, method, csize, size, offset, dir: name.endsWith('/') });
      p += 46 + nameLen + extraLen + commLen;
    }
    return out;
  }

  async function readEntry(blob, entry) {
    if (entry.size > MAX_META) return null;
    const h = await read(blob, entry.offset, entry.offset + 30);
    if (u32(h, 0) !== 0x04034b50) return null;
    const start = entry.offset + 30 + u16(h, 26) + u16(h, 28);
    const raw = blob.slice(start, start + entry.csize);
    let bytes;
    if (entry.method === 0) bytes = await raw.arrayBuffer();
    else if (entry.method === 8 && typeof DecompressionStream !== 'undefined') {
      bytes = await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
    } else return null;
    return new TextDecoder().decode(bytes).replace(/^\uFEFF/, '');
  }

  // ---------- lectores de fichas ----------
  const clean = (v) => (v == null ? '' : String(v)).trim().slice(0, 80);
  function jsonLoose(text) {
    try { return JSON.parse(text); } catch {}
    try { return JSON.parse(text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1')); } catch { return null; }
  }
  // "[1.20.1,1.21)" -> "≥1.20.1 <1.21" (rangos de Maven que usa Forge)
  function prettyRange(r) {
    const m = String(r).trim().match(/^([\[(])\s*([^,\])]*)\s*(?:,\s*([^\])]*))?\s*([\])])$/);
    if (!m) return String(r);
    const [, lo, a, b, hi] = m;
    if (b === undefined) return a;
    const parts = [];
    if (a) parts.push((lo === '[' ? '≥' : '>') + a);
    if (b) parts.push((hi === ']' ? '≤' : '<') + b);
    return parts.join(' ');
  }
  function mcRange(v) {
    if (!v) return '';
    if (Array.isArray(v)) return v.map(String).join(', ');
    if (typeof v === 'object') return v.versions ? mcRange(v.versions) : '';
    return String(v);
  }
  // TOML mínimo: suficiente para mods.toml (bloques [[mods]] y [[dependencies.x]])
  function parseToml(text) {
    const blocks = [];
    let cur = { _table: '' };
    blocks.push(cur);
    let multi = null;
    for (const line of text.split(/\r?\n/)) {
      if (multi) { if (line.includes("'''") || line.includes('"""')) multi = null; continue; }
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const tbl = t.match(/^\[\[?\s*([^\]]+?)\s*\]\]?/);
      if (tbl) { cur = { _table: tbl[1] }; blocks.push(cur); continue; }
      const kv = t.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
      if (!kv) continue;
      let v = kv[2].trim();
      if (v.startsWith("'''") || v.startsWith('"""')) { if (!v.slice(3).includes(v.slice(0, 3))) multi = true; continue; }
      const q = v.match(/^"((?:[^"\\]|\\.)*)"|^'([^']*)'/);
      if (q) v = q[1] != null ? q[1] : q[2];
      else v = v.replace(/\s+#.*$/, '');
      cur[kv[1]] = v;
    }
    return blocks;
  }
  function yamlTop(text, key) {
    const m = text.match(new RegExp('^' + key + '\\s*:\\s*["\']?([^"\'\\r\\n#]+)', 'm'));
    return m ? m[1].trim() : '';
  }
  function manifest(text) {
    const o = {};
    (text || '').replace(/\r?\n /g, '').split(/\r?\n/).forEach((l) => { const i = l.indexOf(':'); if (i > 0) o[l.slice(0, i).trim()] = l.slice(i + 1).trim(); });
    return o;
  }

  async function modInfo(blob, entries) {
    const byName = new Map(entries.map((e) => [e.name, e]));
    const get = async (n) => (byName.has(n) ? readEntry(blob, byName.get(n)).catch(() => null) : null);
    let txt;

    if ((txt = await get('fabric.mod.json'))) {
      const j = jsonLoose(txt);
      if (j) return { kind: 'mod', loader: 'Fabric', name: clean(j.name || j.id), version: clean(j.version), mc: clean(mcRange(j.depends && j.depends.minecraft)) };
    }
    if ((txt = await get('quilt.mod.json'))) {
      const j = jsonLoose(txt), q = (j && j.quilt_loader) || {};
      const dep = (q.depends || []).find((d) => d && (d === 'minecraft' || d.id === 'minecraft'));
      if (j) return { kind: 'mod', loader: 'Quilt', name: clean((q.metadata && q.metadata.name) || q.id), version: clean(q.version), mc: clean(mcRange(dep && dep.versions)) };
    }
    for (const [file, loader] of [['META-INF/neoforge.mods.toml', 'NeoForge'], ['META-INF/mods.toml', 'Forge']]) {
      if (!(txt = await get(file))) continue;
      const blocks = parseToml(txt);
      const mod = blocks.find((b) => b._table === 'mods') || {};
      const mcDep = blocks.find((b) => /^dependencies\./.test(b._table) && b.modId === 'minecraft') || {};
      let version = mod.version || '';
      if (/\$\{/.test(version)) version = manifest(await get('META-INF/MANIFEST.MF'))['Implementation-Version'] || '';
      const isNeo = loader === 'NeoForge' || blocks.some((b) => b.modId === 'neoforge');
      return { kind: 'mod', loader: isNeo ? 'NeoForge' : 'Forge', name: clean(mod.displayName || mod.modId), version: clean(version), mc: clean(mcDep.versionRange ? prettyRange(mcDep.versionRange) : '') };
    }
    if ((txt = await get('mcmod.info'))) {
      let j = jsonLoose(txt);
      if (j && !Array.isArray(j)) j = j.modList || j.modlist || [j];
      const m = (j && j[0]) || {};
      return { kind: 'mod', loader: 'Forge', name: clean(m.name || m.modid), version: clean(m.version), mc: clean(m.mcversion) };
    }
    for (const [file, loader] of [['paper-plugin.yml', 'Paper'], ['plugin.yml', 'Bukkit / Spigot / Paper'], ['bungee.yml', 'BungeeCord'], ['velocity-plugin.json', 'Velocity']]) {
      if (!(txt = await get(file))) continue;
      if (file.endsWith('.json')) { const j = jsonLoose(txt) || {}; return { kind: 'plugin', loader, name: clean(j.name || j.id), version: clean(j.version), mc: '' }; }
      return { kind: 'plugin', loader, name: clean(yamlTop(txt, 'name')), version: clean(yamlTop(txt, 'version')), mc: clean(yamlTop(txt, 'api-version')) };
    }
    if ((txt = await get('modrinth.index.json'))) {
      const j = jsonLoose(txt) || {}, d = j.dependencies || {};
      const loader = d['fabric-loader'] ? 'Fabric' : d.neoforge ? 'NeoForge' : d.forge ? 'Forge' : d['quilt-loader'] ? 'Quilt' : '';
      return { kind: 'pack', loader, name: clean(j.name), version: clean(j.versionId), mc: clean(d.minecraft), mods: (j.files || []).length };
    }
    if ((txt = await get('manifest.json'))) {
      const j = jsonLoose(txt);
      if (j && j.minecraft && j.manifestType === 'minecraftModpack') {
        const ml = ((j.minecraft.modLoaders || [])[0] || {}).id || '';
        return { kind: 'pack', loader: clean(ml.split('-')[0].replace(/^\w/, (c) => c.toUpperCase())), name: clean(j.name), version: clean(j.version), mc: clean(j.minecraft.version), mods: (j.files || []).length };
      }
    }
    const mf = manifest(await get('META-INF/MANIFEST.MF'));
    if (mf['Main-Class']) return { kind: 'runnable', mainClass: clean(mf['Main-Class']) };
    return null;
  }

  // Resultado: { entries: [{name,size,dir,exec}], files, dirs, execs: [names], mod } o { error }
  async function inspectArchive(blob, fileName) {
    if (!/\.(zip|jar|mrpack)$/i.test(fileName || '')) return null;
    try {
      const entries = await listEntries(blob);
      const files = entries.filter((e) => !e.dir);
      const dirs = new Set();
      for (const e of entries) {
        const parts = e.name.split('/');
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
      }
      const execs = files.filter((e) => EXEC_INSIDE.test(e.name)).map((e) => e.name);
      const mod = await modInfo(blob, entries);
      return {
        entries: files.map((e) => ({ name: e.name, size: e.size, exec: EXEC_INSIDE.test(e.name) })),
        files: files.length, dirs: dirs.size, execs, mod,
      };
    } catch (e) {
      console.warn(e);
      return { error: true };
    }
  }

  window.inspectArchive = inspectArchive;
})();
