// Single-process collaboration relay. Keep the SQLite database outside the project.

const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');

const token = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
class Invalid extends Error {}
class RateLimited extends Invalid {}
function check(condition, reason) {
  if (!condition) throw new Invalid(reason);
}
function field(value, limit = 80) {
  check(typeof value === 'string' && value.trim() && value.length <= limit && !value.includes('\0'), 'Check the input length and try again.');
  return value.trim();
}
function portable(value) {
  check(typeof value === 'string' && value.length <= 512, 'Invalid project path.');
  const path = value.normalize('NFC');
  for (const name of path.split('/')) {
    check(name && Buffer.byteLength(name) <= 240 && !/[\\:*?"<>|\x00-\x1f]|[ .]$/.test(name)
      && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])([.]|$)/i.test(name), 'Choose a portable file name without reserved characters or relative paths.');
  }
  return path;
}
function database(file) {
  const { DatabaseSync } = require('node:sqlite');
  return initialize(new DatabaseSync(file));
}
function initialize(db) {
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT UNIQUE, digest TEXT UNIQUE, expires INTEGER);
    CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, name TEXT, canonical TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS members(room TEXT, user TEXT, role TEXT, PRIMARY KEY(room,user));
    CREATE TABLE IF NOT EXISTS passwords(room TEXT PRIMARY KEY, digest TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS invites(digest TEXT PRIMARY KEY, room TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, room TEXT, author TEXT, kind TEXT, body TEXT, at INTEGER);
    CREATE INDEX IF NOT EXISTS history ON events(room,id);
    CREATE TABLE IF NOT EXISTS parts(revision TEXT, position INTEGER, data BLOB, PRIMARY KEY(revision,position));
    CREATE TABLE IF NOT EXISTS files(room TEXT, path TEXT, canonical TEXT, revision TEXT, digest TEXT, bytes INTEGER, data BLOB, PRIMARY KEY(room,canonical));`);
  return db;
}
function issue(db, name, days = 30) {
  const key = token();
  check(Number.isInteger(days) && days > 0 && days <= 365, 'Use 1 to 365 days.');
  db.prepare('INSERT INTO users VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET digest=excluded.digest, expires=excluded.expires')
    .run(randomUUID(), field(name, 48), hash(key), Date.now() + days * 86400000);
  return key;
}
function relay(db, server = createServer((req, res) => res.writeHead(404).end()), hostKey) {
  const ws = new WebSocketServer({ server, maxPayload: 23 * 1024 * 1024, perMessageDeflate: false,
    verifyClient: ({ req }) => !req.headers.origin });
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const chunkSize = 4 * 1024 * 1024;
  const uploads = new Map();
  run('DELETE FROM parts WHERE revision NOT IN (SELECT revision FROM files)');
  // The LAN host uses in-memory SQLite WASM. Keep large buffers outside its heap.
  const localParts = hostKey ? new Map() : undefined;
  function removeParts(revision) {
    if (localParts) localParts.delete(revision);
    else run('DELETE FROM parts WHERE revision=?', revision);
  }
  function discard(uid) {
    const upload = uploads.get(uid);
    if (!upload) return;
    removeParts(upload.id);
    uploads.delete(uid);
  }
  function valid(client) {
    return client.user && get('SELECT 1 FROM users WHERE id=? AND digest=? AND expires>?', client.user.id, client.digest, Date.now());
  }
  function send(client, payload) {
    if (client.readyState !== WebSocket.OPEN) return;
    if (client.bufferedAmount > 24 * 1024 * 1024) return client.terminate();
    client.send(JSON.stringify(payload));
  }
  function members(room) {
    const online = new Map();
    for (const peer of ws.clients) {
      if (peer.room === room && peer.readyState === WebSocket.OPEN) online.set(peer.user.id, peer.beacon);
    }
    return all('SELECT u.id,u.name,m.role FROM members m JOIN users u ON u.id=m.user WHERE m.room=? ORDER BY u.name', room)
      .map(user => ({ ...user, beacon: online.get(user.id) }));
  }
  function broadcast(room, payload) {
    for (const peer of ws.clients) {
      if (peer.room !== room) continue;
      if (!valid(peer)) peer.close(4001, 'Session expired');
      else send(peer, payload);
    }
  }
  function presence(room) {
    if (room) broadcast(room, { type: 'members', room, members: members(room) });
  }
  function directory(client) {
    const rooms = all('SELECT r.id,r.name,m.role FROM rooms r JOIN members m ON r.id=m.room WHERE m.user=? ORDER BY r.name', client.user.id);
    send(client, { type: 'directory', rooms, user: client.user, beacon: client.beacon });
  }
  function record(room, client, body, kind = 'activity') {
    const at = Date.now();
    const author = client.user.name;
    const id = run('INSERT INTO events(room,author,kind,body,at) VALUES(?,?,?,?,?)', room, author, kind, body, at).lastInsertRowid;
    broadcast(room, { type: 'event', room, event: { id, at, author, kind, body } });
  }
  function open(client, room) {
    const old = client.room;
    client.room = room;
    if (old !== room) presence(old);
    const files = all('SELECT path,revision,digest,bytes FROM files WHERE room=? ORDER BY path', room);
    const events = all('SELECT id,author,kind,body,at FROM events WHERE room=? ORDER BY id DESC LIMIT 150', room).reverse();
    send(client, { type: 'snapshot', room, files, events, members: members(room) });
    presence(room);
  }
  // Throttle before account creation, across socket reconnects from the same address.
  const attempts = new Map();
  function start(client, msg) {
    const address = client.address;
    const now = Date.now();
    let bucket = attempts.get(address);
    if (!bucket || bucket.until < now) {
      bucket = { count: 0, until: now + 60000 };
      attempts.set(address, bucket);
    }

    check(/^[\w-]{43}$/.test(msg.key) && /^[LR]-[\w-]{22}$/.test(msg.password), 'Invalid workspace password.');
    const creating = msg.action === 'create';
    check(creating || msg.action === 'join', 'Invalid action.');
    if (creating && hostKey) check(msg.key === hostKey, 'Only the host can create a workspace here.');
    client.digest = hash(msg.key);
    const digest = hash(msg.password);
    const existing = get('SELECT id,name,expires FROM users WHERE digest=?', client.digest);
    // Already authenticated devices can recover together after a network outage.
    if (!existing && ++bucket.count > 20) throw new RateLimited('Too many attempts. Retrying in one minute.');
    const active = get(`SELECT p.room FROM passwords p JOIN members m ON m.room=p.room
      JOIN users u ON u.id=m.user WHERE m.role='owner' AND u.expires>? AND
      ((? IS NULL AND p.digest=?) OR EXISTS (SELECT 1 FROM members WHERE room=p.room AND user=?))`,
      now, existing?.id ?? null, digest, existing?.id ?? null);
    if (msg.op === 'joinById' || msg.workspaceId !== undefined) {
      check(!creating && typeof msg.workspaceId === 'string' && /^[a-f0-9]{8}$/i.test(msg.workspaceId)
        && active?.room.slice(0, 8) === msg.workspaceId.toLowerCase(), 'Workspace ID or password is incorrect, or the workspace has closed.');
    }
    let room = active?.room;
    let user = existing;
    if (existing) {
      check(existing.expires > now && room && get('SELECT 1 FROM members WHERE room=? AND user=?', room, existing.id),
        'This workspace has closed or your access has ended.');
    } else {
      check(creating ? !room : !!room, creating ? 'Password unavailable. Create again.' : 'Invalid password or closed workspace.');
      user = { id: randomUUID(), name: (creating ? 'Host ' : 'Developer ') + randomBytes(4).toString('hex') };
      db.exec('BEGIN IMMEDIATE');
      try {
        if (creating) {
          room = randomUUID();
          const name = 'Workspace ' + room.slice(0, 8).toUpperCase();
          run('INSERT INTO rooms VALUES(?,?,?)', room, name, name.toUpperCase());
          run('INSERT INTO passwords VALUES(?,?)', room, digest);
        }
        run('INSERT INTO users VALUES(?,?,?,?)', user.id, user.name, client.digest, now + 30 * 86400000);
        run('INSERT INTO members VALUES(?,?,?)', room, user.id, creating ? 'owner' : 'editor');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    client.quick = true;
    client.user = { id: user.id, name: user.name };
    client.beacon = token();
    directory(client);
    open(client, room);
    if (!existing) record(room, client, creating ? 'created the workspace' : 'joined');
  }

  function leave(client, room, role) {
    const closing = role === 'owner';
    db.exec('BEGIN IMMEDIATE');
    try {
      if (closing) {
        for (const table of ['passwords', 'invites', 'members']) run('DELETE FROM ' + table + ' WHERE room=?', room);
      } else run('DELETE FROM members WHERE room=? AND user=?', room, client.user.id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    for (const peer of ws.clients) {
      if (peer.room !== room || (!closing && peer.user.id !== client.user.id)) continue;
      peer.room = undefined;
      if (peer !== client) peer.close(4003, 'Workspace closed');
    }
    if (!closing) {
      record(room, client, 'left');
      presence(room);
    }
  }
  function request(client, msg) {
    const { op } = msg;
    if (!client.user && (op === 'start' || op === 'joinById')) return start(client, msg);
    if (!client.user) {
      client.digest = hash(field(msg.key, 64));
      const user = get('SELECT id,name FROM users WHERE digest=? AND expires>?', client.digest, Date.now());
      if (!user || op !== 'auth' || get('SELECT 1 FROM members m JOIN passwords p ON p.room=m.room WHERE m.user=?', user.id)) return client.close(4001, 'Invalid or expired key');
      client.user = user;
      client.beacon = token();
      directory(client);
      return;
    }
    if (!valid(client)) return client.close(4001, 'Session expired');
    const uid = client.user.id;
    if (client.quick) check(!['create','join','invite'].includes(op), 'This action requires a separate session.');
    if (op === 'create') {
      const name = field(msg.name).normalize('NFC');
      const id = randomUUID();
      db.exec('BEGIN IMMEDIATE');
      try {
        check(run('INSERT OR IGNORE INTO rooms VALUES(?,?,?)', id, name, name.toUpperCase()).changes, 'That workspace name is already in use.');
        run('INSERT INTO members VALUES(?,?,?)', id, uid, 'owner');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      directory(client);
      open(client, id);
      record(id, client, 'created the workspace');
      return;
    }
    if (op === 'join') {
      const digest = hash(field(msg.code));
      const invite = get('SELECT room FROM invites WHERE digest=? AND expires>?', digest, Date.now());
      check(invite, 'Invitation expired or already used. Ask the owner for a new code.');
      const { room } = invite;
      db.exec('BEGIN IMMEDIATE');
      try {
        check(run('INSERT OR IGNORE INTO members VALUES(?,?,?)', room, uid, 'pending').changes, 'You already belong to this workspace or have a pending request.');
        check(run('DELETE FROM invites WHERE digest=?', digest).changes, 'Invitation already used.');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      directory(client);
      const owner = get("SELECT user FROM members WHERE room=? AND role='owner'", room);
      for (const peer of ws.clients) {
        if (peer.user?.id === owner.user && valid(peer)) send(peer, { type: 'request', room });
      }
      presence(room);
      return;
    }
    const room = field(msg.room);
    const role = get('SELECT role FROM members WHERE room=? AND user=?', room, uid)?.role;
    check(role && role !== 'pending', 'Access requires owner approval.');
    if (op === 'open') return open(client, room);
    check(client.room === room, 'Reopen this workspace before continuing.');
    if (op === 'leave') return leave(client, room, role);
    if (op === 'invite') {
      check(role === 'owner', 'Only owners can invite members.');
      const code = token();
      run('DELETE FROM invites WHERE expires<=?', Date.now());
      run('INSERT INTO invites VALUES(?,?,?)', hash(code), room, Date.now() + 86400000);
      return { code };
    }
    if (op === 'role') {
      check(role === 'owner' && ['editor','viewer','remove'].includes(msg.role), 'Only owners can change access.');
      const user = field(msg.user);
      const target = get('SELECT name FROM users JOIN members ON users.id=members.user WHERE room=? AND user=? AND role!=?', room, user, 'owner');
      check(target, 'This membership has changed.');
      const rotate = client.quick && msg.role !== 'editor';
      const password = rotate ? (hostKey ? 'L-' : 'R-') + randomBytes(16).toString('base64url') : undefined;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (msg.role === 'remove') run('DELETE FROM members WHERE room=? AND user=?', room, user);
        else run('UPDATE members SET role=? WHERE room=? AND user=?', msg.role, room, user);
        if (rotate) run('UPDATE passwords SET digest=? WHERE room=?', hash(password), room);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      for (const peer of ws.clients) {
        if (peer.user?.id !== user || !valid(peer)) continue;
        if (peer.room === room && msg.role === 'remove') {
          peer.room = undefined;
          if (peer.quick) { peer.close(4003, 'Access removed'); continue; }
        }
        directory(peer);
      }
      if (rotate) send(client, { type: 'rotated', room, password });
      presence(room);
      record(room, client, msg.role === 'remove' ? 'removed ' + target.name : 'gave ' + target.name + ' ' + msg.role + ' access');
      return;
    }
    if (op === 'chat' || op === 'snippet') {
      const body = field(msg.body, op === 'snippet' ? 32000 : 4000);
      record(room, client, op === 'snippet' ? msg.body : body, op);
      return;
    }
    const path = portable(msg.path);
    const canonical = path.toUpperCase().normalize('NFC');
    const old = get('SELECT path,revision,digest,bytes FROM files WHERE room=? AND canonical=?', room, canonical);
    check(!old || old.path === path, 'A file with different capitalization already exists.');
    if (op === 'part') {
      check(old && old.revision === msg.revision && Number.isSafeInteger(msg.position), 'File changed. Download again.');
      const part = localParts
        ? localParts.get(old.revision)?.get(msg.position)
        : get('SELECT data FROM parts WHERE revision=? AND position=?', old.revision, msg.position)?.data;
      check(part, 'Missing file chunk.');
      return { data: Buffer.from(part.buffer, part.byteOffset, part.byteLength).toString('base64') };
    }
    if (op === 'read') {
      check(!old || old.bytes <= 16777216, 'Use Download with the updated extension for large files.');
      check(old, 'File no longer exists.');
      return { ...old, data: Buffer.from(get('SELECT data FROM files WHERE room=? AND canonical=?', room, canonical).data).toString('base64') };
    }
    check(role === 'owner' || role === 'editor', 'Editing requires editor access.');
    const upload = uploads.get(uid);
    if (op === 'cancelUpload') {
      if (upload && upload.id === msg.upload && upload.room === room) discard(uid);
      return;
    }
    if (op === 'finish' && old && old.revision === msg.upload) return old;
    check((old?.revision ?? null) === msg.revision, 'Conflict: this file changed. Keep your draft and reopen the latest version before merging.');
    if (op === 'delete') {
      check(old, 'File already deleted.');
      run('DELETE FROM files WHERE room=? AND canonical=?', room, canonical);
      removeParts(old.revision);
      broadcast(room, { type: 'deleted', room, path });
      record(room, client, 'deleted ' + path);
      return;
    }
    if (op === 'begin') {
      check(Number.isSafeInteger(msg.bytes) && msg.bytes > 16777216 && msg.bytes <= 300 * 1048576, 'Large files must be at most 300 MiB.');
      if (upload && upload.request === msg.request && upload.room === room && upload.path === path) return { code: upload.id };
      check(typeof msg.request === 'string' && msg.request.length === 32, 'Invalid upload ID.');
      discard(uid);
      const id = randomUUID();
      localParts?.set(id, new Map());
      uploads.set(uid, { id, room, path, revision: msg.revision, request: msg.request, bytes: msg.bytes,
        hash: createHash('sha256'), position: 0, updated: Date.now() });
      return { code: id };
    }
    let revision, digest, size, bytes;
    if (op === 'append' || op === 'finish') {
      check(upload && upload.id === msg.upload && upload.path === path && upload.room === room &&
        upload.revision === msg.revision, 'Upload expired. Share the file again.');
      if (op === 'append') {
        const { position, data } = msg;
        check(Number.isSafeInteger(position) && position >= 0 && position < upload.bytes &&
          typeof data === 'string' && data.length <= Math.ceil(chunkSize / 3) * 4, 'Invalid file chunk.');
        const part = Buffer.from(data, 'base64');
        check(part.length === Math.min(chunkSize, upload.bytes - position) && part.toString('base64') === data, 'Invalid chunk size.');
        if (position < upload.position && position === upload.position - part.length) return;
        check(position === upload.position, 'Unexpected chunk offset.');
        if (localParts) localParts.get(upload.id).set(position, part);
        else run('INSERT INTO parts VALUES(?,?,?)', upload.id, position, part);
        upload.hash.update(part);
        upload.position += part.length;
        upload.updated = Date.now();
        return;
      }
      check(upload.position === upload.bytes, 'Incomplete upload.');
      digest = upload.hash.copy().digest('hex');
      check(digest === msg.digest, 'File changed during upload. Try again.');
      size = upload.bytes;
      revision = upload.id;
      bytes = null;
    } else {
      check(op === 'write' && typeof msg.data === 'string', 'Invalid upload.');
      bytes = Buffer.from(msg.data, 'base64');
      check(bytes.length <= 16777216 && bytes.toString('base64') === msg.data, 'Use chunked upload above 16 MiB.');
      revision = randomUUID();
      digest = hash(bytes);
      size = bytes.length;
    }
    if (!old) {
      check(get('SELECT count(*) AS n FROM files WHERE room=?', room).n < 10000, 'Workspace file limit reached.');
      const parts = path.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const prefix = parts.slice(0,i).join('/');
        const key = prefix.toUpperCase().normalize('NFC');
        const nested = get('SELECT path FROM files WHERE room=? AND canonical>=? AND canonical<? LIMIT 1', room, key+'/', key+'0');
        check(!get('SELECT 1 FROM files WHERE room=? AND canonical=?', room, key) &&
          (!nested || (i < parts.length && nested.path.startsWith(prefix+'/'))), 'File or folder name conflicts with another project path.');
      }
    }
    run('INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?,?)', room, path, canonical, revision, digest, size, bytes);
    if (op === 'finish') uploads.delete(uid);
    if (old) removeParts(old.revision);
    const file = { path, revision, digest, bytes: size };
    broadcast(room, { type: 'file', room, file });
    record(room, client, (old ? 'updated ' : 'shared ') + path);
    return file;
  }
  ws.on('connection', (client, req) => {
    client.address = req.socket.remoteAddress;
    client.alive = true;
    let credit = 100;
    let last = Date.now();
    client.on('pong', () => { client.alive = true; });
    client.on('error', () => client.terminate());
    client.on('close', () => presence(client.room));
    client.on('message', data => {
      let id;
      try {
        const now = Date.now();
        credit = Math.min(100, credit + (now-last)/20) - 1;
        last = now;
        check(credit >= 0, 'Too many requests. Retry in a few seconds.');
        const msg = JSON.parse(data.toString());
        check(Number.isSafeInteger(msg?.id), 'Invalid message.');
        id = msg.id;
        const result = request(client, msg);
        send(client, { type: 'reply', id, result });
      } catch (error) {
        send(client, { type: 'reply', id, retry: error instanceof RateLimited, error: error instanceof Invalid ? error.message : 'Request failed. Check the server and retry.' });
      }
    });
  });
  const heartbeat = setInterval(() => {
    for (const [uid, upload] of uploads) {
      if (Date.now() - upload.updated > 180000) discard(uid);
    }
    for (const [address, bucket] of attempts) if (bucket.until < Date.now()) attempts.delete(address);
    for (const client of ws.clients) {
      if (!client.alive || !client.user) client.terminate();
      else if (!valid(client)) client.close(4001, 'Session expired');
      else { client.alive = false; client.ping(); }
    }
  }, 15000);
  ws.on('close', () => clearInterval(heartbeat));
  return { ws, server };
}
module.exports = { database, initialize, issue, relay, portable };
if (require.main === module) {
  process.umask(0o077);
  const db = database(process.env.WORKSPACE_DB || 'workspace.sqlite');
  const [, , action, name, days] = process.argv;
  if (action === 'issue') console.log(issue(db, name, days ? Number(days) : undefined));
  else if (action === 'revoke') db.prepare('UPDATE users SET expires=0 WHERE name=?').run(field(name));
  else if (action === 'serve') {
    const { TLS_CERT, TLS_KEY, PORT, HOST } = process.env;
    const secure = TLS_CERT || TLS_KEY;
    const server = secure ? require('node:https').createServer({ cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) }) : undefined;
    relay(db, server).server.listen(Number(PORT || 8787), secure ? HOST || '0.0.0.0' : '127.0.0.1', () => console.log('Workspace relay listening'));
  } else throw Error('Use issue <name> [days], revoke <name> or serve.');
}
