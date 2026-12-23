const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { database, issue, relay, portable } = require('./workspace-server.cjs');
const { Connection, endpoint } = require('../out/shared/connection');

async function waitFor(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw Error('Timeout waiting for ' + label);
}
async function main() {
  for (const bad of ['../key', '/absolute', 'a\\b', 'NUL.txt', 'C:/name', 'a/./b','a.','a//b']) assert.throws(() => portable(bad));
  assert.throws(() => endpoint('ws://example.com'));
  assert.throws(() => endpoint('wss://name:password@example.com'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devsnip-relay-'));
  const file = path.join(dir, 'test.db');
  let db = database(file);
  function startRelay() {
    const { TLS_CERT, TLS_KEY } = process.env;
    const server = TLS_CERT ? require('node:https').createServer({
      cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY)
    }) : undefined;
    return relay(db, server);
  }
  let service = startRelay();
  const clients = [];
  async function start(port) {
    service.server.listen(port, '127.0.0.1');
    await once(service.server, 'listening');
    return service.server.address().port;
  }
  async function stop() {
    for (const socket of service.ws.clients) socket.terminate();
    await new Promise(resolve => service.ws.close(resolve));
    await new Promise(resolve => service.server.close(resolve));
    db.close();
  }
  try {
    const port = await start(0);
    function connect(name, key = issue(db, name)) {
      const history = [];
      const client = new Connection((process.env.TLS_CERT ? 'wss' : 'ws') + '://127.0.0.1:' + port, key, msg => history.push(msg), () => {});
      client.history = history;
      clients.push(client);
      client.connect();
      return client;
    }
    const owner = connect('Owner');
    const guest = connect('Guest');
    const other = connect('Other');
    const invalid = connect('Unknown', 'bad-key');
    const expiredKey = issue(db, 'Expired');
    db.prepare('UPDATE users SET expires=0 WHERE name=?').run('Expired');
    const expired = connect('Expired', expiredKey);
    await waitFor(() => owner.online && guest.online && other.online &&
      [invalid, expired].every(client => client.history.some(m => m.state === 'Disconnected')), 'authentication');
    await owner.call('create', { name: 'Project' });
    const room = owner.room;
    await assert.rejects(other.call('create', { name: 'project' }), /in use/);
    await assert.rejects(other.call('open', { room }), /approval/);
    const stale = await owner.call('invite', {});
    db.prepare('UPDATE invites SET expires=0').run();
    await assert.rejects(other.call('join', stale), /expired/);
    const invite = await owner.call('invite', {});
    await guest.call('join', invite);
    await assert.rejects(other.call('join', invite), /already used/);
    await assert.rejects(guest.call('open', { room }), /approval/);
    const user = guest.history.find(m => m.type === 'directory').user.id;
    await owner.call('role', { user, role: 'viewer' });
    await guest.call('open', { room });
    await guest.call('chat', { body: 'ready' });
    await owner.call('snippet', { body: 'console.log(1)' });
    await waitFor(() => owner.history.some(m => m.event?.body === 'ready') &&
      guest.history.some(m => m.event?.body === 'console.log(1)'), 'chat and snippet delivery');
    const upload = { path: 'demo/é.txt', revision: null, data: Buffer.from('hello\r\n').toString('base64') };
    await assert.rejects(guest.call('write', upload), /editor/);
    await owner.call('role', { user, role: 'editor' });
    const created = await guest.call('write', upload);
    await waitFor(() => owner.files.has(upload.path), 'file metadata');
    assert.equal((await owner.call('read', upload)).data, upload.data);
    await assert.rejects(owner.call('write', { ...upload, path: 'DEMO/new.txt' }), /conflicts/);
    const edit = { ...upload, revision: created.revision };
    const results = await Promise.allSettled([guest.call('write', edit), owner.call('write', edit)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.match(results.find(r => r.status === 'rejected').reason.message, /Conflict/);
    const big = Buffer.alloc(10 * 1024 * 1024, 222).toString('base64');
    await guest.call('write', { path: 'large.bin', revision: null, data: big });
    assert.equal((await owner.call('read', { path: 'large.bin' })).data, big);
    for (let i = 0; i < 120; i++) {
      await guest.call('write', { ...upload, path: 'project/src/file-' + i });
      await new Promise(resolve => setTimeout(resolve, 24));
    }
    await stop();
    await waitFor(() => !owner.online && !guest.online, 'disconnect');
    db = database(file);
    service = startRelay();
    await start(port);
    await waitFor(() => guest.history.filter(m => m.type === 'snapshot').length >= 2 && owner.online, 'recovery');
    assert.equal(guest.files.size, 122);
    assert.equal(guest.room, room);
    await guest.call('delete', guest.files.get('large.bin'));
    await waitFor(() => !owner.files.has('large.bin'), 'live delete');
    await owner.call('role', { user, role: 'remove' });
    await assert.rejects(guest.call('read', { room, path: upload.path }), /approval/);
    issue(db, 'Owner');
    await assert.rejects(owner.call('invite', {}), /Disconnected/);
    console.log('Workspace tests passed: authentication, roles, invitations, paths, conflicts, 10 MiB binary, 120 nested files, restart, reconnect and revocation.');
  } finally {
    for (const client of clients) client.dispose();
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
