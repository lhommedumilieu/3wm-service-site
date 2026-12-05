// Serveur multijoueur de Cendres de Vael : parties en coopération (2 à 4) et monde partagé (régions de 20 joueurs).
const { WebSocketServer } = require('ws');
const fs = require('fs'), path = require('path');
const SAVES = path.join(__dirname, 'saves'); fs.mkdirSync(SAVES, { recursive: true });
const PORT = process.env.PORT || 8787;
const MAX = 4;
const wss = new WebSocketServer({ port: PORT, maxPayload: 2 * 1024 * 1024 });
const rooms = new Map(); // code -> { members: Map(id -> ws), host: id }
let nextId = 1;
const LET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const newCode = () => { let c; do { c = Array.from({ length: 4 }, () => LET[Math.floor(Math.random() * LET.length)]).join(''); } while (rooms.has(c)); return c; };
const send = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
const others = (room, id, m) => { for (const [mid, w] of room.members) if (mid !== id) send(w, m); };
const info = ws => ({ id: ws.id, name: ws.name, cls: ws.cls });
const clean = s => String(s || '').replace(/[<>&"]/g, '').slice(0, 16) || 'Héros';

function leave(ws) {
  const room = rooms.get(ws.room); if (!room) return;
  room.members.delete(ws.id); ws.room = null;
  if (!room.members.size) { room.emptySince = Date.now(); return; } // la partie reste ouverte 10 min (reconnexion)
  others(room, ws.id, { t: 'peer-', id: ws.id });
  if (room.host === ws.id) { room.host = room.members.keys().next().value; for (const w of room.members.values()) send(w, { t: 'host', id: room.host }); }
}


// ===== Monde partagé : chaque région est découpée en instances de 20 joueurs max =====
const WMAX = 20;
const zones = new Map();   // zone -> Map(numéro d'instance -> Map(id -> ws))
const byUid = new Map();   // identifiant joueur -> ws (pour les amis et invitations)
const okUid = u => /^[a-z0-9]{8,16}$/.test(String(u || ''));
const winfo = ws => ({ id: ws.id, name: ws.name, cls: ws.cls, l: ws.wl | 0, u: ws.uid });
function winst(ws) { const z = zones.get(ws.wz); return z ? z.get(ws.wi) : null; }
function wothers(ws, m) { const I = winst(ws); if (!I) return; for (const [id, w] of I) if (id !== ws.id) send(w, m); }
function wleave(ws) {
  const z = zones.get(ws.wz); if (!z) { ws.wz = null; return; }
  const I = z.get(ws.wi); if (I) { I.delete(ws.id); for (const w of I.values()) send(w, { t: 'w-', id: ws.id }); if (!I.size) z.delete(ws.wi); }
  if (!z.size) zones.delete(ws.wz); ws.wz = null; ws.wi = 0;
}
function wjoin(ws, zone, pref) {
  if (ws.wz) wleave(ws);
  let z = zones.get(zone); if (!z) { z = new Map(); zones.set(zone, z); }
  let pick = 0;
  // d'abord l'instance d'un ami (s'il reste de la place), sinon la plus remplie qui n'est pas pleine
  for (const u of (Array.isArray(pref) ? pref.slice(0, 50) : [])) { const f = byUid.get(u); if (f && f.wz === zone && z.get(f.wi) && z.get(f.wi).size < WMAX) { pick = f.wi; break; } }
  if (!pick) { let best = -1; for (const [n, I] of z) if (I.size < WMAX && I.size > best) { best = I.size; pick = n; } }
  if (!pick) { pick = 1; while (z.has(pick)) pick++; z.set(pick, new Map()); }
  const I = z.get(pick); I.set(ws.id, ws); ws.wz = zone; ws.wi = pick;
  send(ws, { t: 'w-joined', z: zone, i: pick, id: ws.id, peers: [...I.values()].filter(w => w !== ws).map(winfo) });
  for (const w of I.values()) if (w !== ws) send(w, { t: 'w+', ...winfo(ws) });
}
function world(ws, m) {
  if (m.t === 'w-hello') {
    ws.name = clean(m.n); ws.cls = ['guerrier', 'magicien', 'chasseur'].includes(m.cls) ? m.cls : 'guerrier'; ws.wl = Math.max(1, Math.min(999, m.l | 0));
    if (okUid(m.u)) { const old = byUid.get(m.u); if (old && old !== ws) { if (old.wz) wleave(old); old.uid = null; } ws.uid = m.u; byUid.set(m.u, ws); }
    return send(ws, { t: 'w-hi', id: ws.id });
  }
  if (!ws.uid) return;
  if (m.t === 'w-join') { const zone = String(m.z || '').slice(0, 40); if (!/^w:[a-z0-9_]+$/.test(zone)) return; ws.wl = Math.max(1, Math.min(999, m.l | 0)) || ws.wl; return wjoin(ws, zone, m.pref); }
  if (m.t === 'w-leave') return wleave(ws);
  if (m.t === 'w-st') { if (!ws.wz) return; m.id = ws.id; ws.wl = m.l | 0 || ws.wl; return wothers(ws, m); }
  if (m.t === 'w-chat') { if (!ws.wz) return; const now = Date.now(); if (now - (ws.lastChat || 0) < 1000) return; ws.lastChat = now;
    return wothers(ws, { t: 'w-chat', id: ws.id, m: String(m.m || '').slice(0, 120) }); }
  if (m.t === 'w-emo') { if (!ws.wz) return; return wothers(ws, { t: 'w-emo', id: ws.id, e: String(m.e || '').slice(0, 8) }); }
  if (m.t === 'w-fon') { // amis en ligne
    const on = {}; for (const u of (Array.isArray(m.u) ? m.u.slice(0, 100) : [])) { const w = byUid.get(u); if (w && w.readyState === 1) on[u] = { z: w.wz || '', i: w.wi || 0, n: w.name, l: w.wl | 0, cls: w.cls }; }
    return send(ws, { t: 'w-fon', on });
  }
  // messages adressés à un joueur : inspecter, demande d'ami, invitation de groupe
  if (['w-insp', 'w-inspR', 'w-fr', 'w-frok', 'w-frno', 'w-inv', 'w-invno'].includes(m.t)) {
    let w = null; if (m.to) { const I = winst(ws); w = I && I.get(m.to); } if (!w && okUid(m.tu)) w = byUid.get(m.tu);
    if (!w || w === ws) return send(ws, { t: 'w-gone', what: m.t });
    m.id = ws.id; m.fu = ws.uid; m.fn = ws.name; m.fc = ws.cls; delete m.to; delete m.tu;
    const s = JSON.stringify(m); if (s.length > 20000) return; return send(w, m);
  }
}

wss.on('connection', ws => {
  ws.id = nextId++; ws.alive = true; ws.msgs = 0;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => {
    if (++ws.msgs > 60) return; // anti-spam : 60 messages / seconde max
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (typeof m.t === 'string' && m.t.startsWith('w-')) return world(ws, m);
    if (m.t === 'create' || m.t === 'join') {
      if (ws.room) leave(ws);
      ws.name = clean(m.name); ws.cls = ['guerrier', 'magicien', 'chasseur'].includes(m.cls) ? m.cls : 'guerrier';
      let code = m.t === 'create' ? newCode() : String(m.room || '').toUpperCase().trim();
      let room = rooms.get(code);
      if (m.t === 'join' && !room && m.rejoin && /^[A-Z]{4}$/.test(code)) { room = { members: new Map(), host: ws.id }; rooms.set(code, room); }
      if (m.t === 'join' && !room) return send(ws, { t: 'err', m: 'Aucune partie avec ce code. Vérifiez les 4 lettres, ou demandez à votre ami de recréer la partie.' });
      if (room && !room.members.size) { room.host = ws.id; room.emptySince = 0; }
      if (room && room.members.size >= MAX) return send(ws, { t: 'err', m: 'La partie est pleine (4 joueurs).' });
      if (!room) { room = { members: new Map(), host: ws.id }; rooms.set(code, room); }
      room.members.set(ws.id, ws); ws.room = code; ws.roomCode = code;
      send(ws, { t: 'joined', room: code, id: ws.id, host: room.host, peers: [...room.members.values()].filter(w => w !== ws).map(info) });
      others(room, ws.id, { t: 'peer+', ...info(ws) });
      return;
    }
    if (m.t === 'cloud') { // sauvegarde en ligne
      const key = String(m.key || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (key.length !== 8) return send(ws, { t: 'cloud', ok: 0, err: 'Code invalide.' });
      const f = path.join(SAVES, key + '.json');
      if (m.op === 'save') { const data = JSON.stringify(m.data || {}); if (data.length > 1.8e6) return send(ws, { t: 'cloud', ok: 0, err: 'Sauvegarde trop grosse.' });
        return fs.writeFile(f, data, e => send(ws, { t: 'cloud', op: 'save', ok: !e, key, err: e ? 'Erreur du serveur.' : undefined })); }
      if (m.op === 'load') return fs.readFile(f, 'utf8', (e, d) => { if (e) return send(ws, { t: 'cloud', op: 'load', ok: 0, err: 'Aucune sauvegarde avec ce code.' }); let data; try { data = JSON.parse(d); } catch { return send(ws, { t: 'cloud', ok: 0, err: 'Sauvegarde abîmée.' }); } send(ws, { t: 'cloud', op: 'load', ok: 1, data }); });
      return;
    }
    if (m.t === 'leave') return leave(ws);
    const room = rooms.get(ws.room); if (!room) return;
    m.id = ws.id;
    if (m.to) { const w = room.members.get(m.to); if (w) send(w, m); return; }
    others(room, ws.id, m);
  });
  ws.on('close', () => { leave(ws); if (ws.wz) wleave(ws); if (ws.uid && byUid.get(ws.uid) === ws) byUid.delete(ws.uid); });
});

setInterval(() => { for (const ws of wss.clients) { ws.msgs = 0; } }, 1000);
setInterval(() => { const now = Date.now(); for (const [c, r] of rooms) if (!r.members.size && r.emptySince && now - r.emptySince > 10 * 60 * 1000) rooms.delete(c); }, 30000);
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); } }, 20000);
console.log('Serveur Cendres de Vael prêt sur le port ' + PORT);
