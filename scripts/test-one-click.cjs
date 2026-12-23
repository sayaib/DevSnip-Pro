const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { hostWorkspace, findWorkspace } = require('../out/shared/lan');
const { Connection } = require('../out/shared/connection');
const { relay, database } = require('./workspace-server.cjs');

const secret = size => randomBytes(size).toString('base64url');
async function wait(test, description) {
  for (let i = 0; i < 200; i++) {
    if (test()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw Error('Timeout: ' + description);
}

async function exercise(local) {
  const password = (local ? 'L-' : 'R-') + secret(16);
  const key = secret(32);
  const db = local ? undefined : database(':memory:');
  const service = local ? await hostWorkspace(password, key) : relay(db);
  const clients = [];
  try {
    if (!local) {
      service.server.listen(0, '127.0.0.1');
      await once(service.server, 'listening');
    }
    const target = local ? service.target : { url: 'ws://127.0.0.1:' + service.server.address().port };
    const login = (action, address, code = password, identity = secret(32), workspaceId) => {
      const log = [];
      const connection = new Connection(address.url, identity, msg => log.push(msg), () => {}, '', { action, workspaceId, password: code, ca: address.ca });
      clients.push(connection);
      connection.log = log;
      connection.connect();
      return connection;
    };
    const owner = login('create', target, password, key);
    await wait(() => owner.room, 'create ' + local);
    const guestTarget = local ? await findWorkspace(password) : target;
    const denied = login('join', guestTarget, 'R-' + secret(16));
    await wait(() => denied.log.some(m => m.state === 'Disconnected'), 'bad password');
    const workspaceId = owner.room.slice(0, 8).toUpperCase();
    const wrongId = workspaceId === '00000000' ? '11111111' : '00000000';
    const mismatch = login('join', guestTarget, password, secret(32), wrongId);
    await wait(() => mismatch.log.some(m => m.state === 'Disconnected'), 'ID mismatch');
    assert.equal(mismatch.online, false);
    const guest = login('join', guestTarget, password, secret(32), workspaceId);
    await wait(() => guest.room && owner.log.some(m => m.members?.length === 2), 'join');
    assert.equal(guest.room, owner.room);
    guest.connect();
    await wait(() => guest.log.filter(m => m.type === 'snapshot').length === 2, 'ID session reconnect');
    assert.equal(guest.log.filter(m => m.type === 'snapshot').at(-1).members.length, 2);
    const file = await guest.call('write', { path: 'demo.txt', revision: null, data: 'SGk=' });
    assert.equal((await owner.call('read', file)).data, 'SGk=');
    const base = { path: 'large.bin', revision: null, request: randomBytes(16).toString('hex') };
    await assert.rejects(guest.call('begin', { ...base, bytes: 300 * 1048576 + 1 }), /300 MiB/);
    const chunk = Buffer.alloc(4 * 1048576, 42);
    const parts = [chunk, chunk, chunk, chunk, Buffer.from('tail')];
    const bytes = 4 * chunk.length + 4;
    const { code: upload } = await guest.call('begin', { ...base, bytes });
    const hash = createHash('sha256');
    for (const [index, part] of parts.entries()) {
      const payload = { ...base, upload, position: index * chunk.length, data: part.toString('base64') };
      await guest.call('append', payload);
      if (!index) await guest.call('append', payload);
      hash.update(part);
    }
    await assert.rejects(guest.call('finish', { ...base, upload, digest: 'bad' }));
    assert(!owner.files.has(base.path));
    const large = await guest.call('finish', { ...base, upload, digest: hash.digest('hex') });
    assert.equal(large.bytes, bytes);
    const tail = await owner.call('part', { ...large, position: 4 * chunk.length });
    assert.equal(Buffer.from(tail.data, 'base64').toString(), 'tail');
    await owner.call('delete', large);
    await assert.rejects(owner.call('part', { ...large, position: 0 }));
    await guest.call('leave', {});
    await assert.rejects(guest.call('read', file));
    const next = login('join', guestTarget);
    await wait(() => next.room, 'reuse password');
    const member = next.log.find(m => m.type === 'directory').user;
    await owner.call('role', { user: member.id, role: 'viewer' });
    const rotated = owner.log.find(m => m.type === 'rotated').password;
    assert.notEqual(rotated, password);
    if (local) service.rotate(rotated);
    const old = login('join', guestTarget);
    await wait(() => old.log.some(m => m.state === 'Disconnected'), 'rotation');
    const fresh = login('join', local ? await findWorkspace(rotated) : target, rotated);
    await wait(() => fresh.room, 'rotated password');
    await assert.rejects(next.call('delete', file), /editor/);
    const attempts = Array.from({ length: 21 }, () => login('join', guestTarget, 'R-' + secret(16)));
    await wait(() => attempts.some(c => c.log.some(m => m.state === 'Offline' && /Too many/.test(m.error))), 'temporary throttling');
    for (const attempt of attempts) attempt.dispose();
    owner.connect();
    await wait(() => owner.log.filter(m => m.type === 'snapshot').length === 2, 'owner reconnect after throttling');
    await owner.call('leave', {});
    await wait(() => next.log.some(m => m.state === 'Disconnected'), 'close');
    const stale = login('join', guestTarget, rotated, key);
    await wait(() => stale.log.some(m => m.state === 'Disconnected'), 'expired password');
    console.log((local ? 'LAN discovery and TLS' : 'Central relay') + ' passed');
  } finally {
    for (const client of clients) client.dispose();
    if (local) service.dispose();
    else {
      await new Promise(resolve => service.ws.close(resolve));
      service.server.close();
      db.close();
    }
  }
}
exercise(false).then(() => exercise(true)).catch(error => { console.error(error); process.exitCode = 1; });
