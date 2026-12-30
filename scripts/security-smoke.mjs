import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = await mkdtemp(join(tmpdir(), 'crm-smoke-'));
const build = fileURLToPath(new URL('../dist/server.cjs', import.meta.url));
const env = { ...process.env, NODE_ENV: 'production', ADMIN_EMAIL: 'admin@example.test' };
delete env.ADMIN_PASSWORD;
delete env.SQLITE_PATH;
const password = 'synthetic-test-password';
const port = 3001;
const base = 'http://127.0.0.1:' + port;
const server = join(cwd, 'server.cjs');
env.NODE_PATH = join(dirname(build), '..', 'node_modules');
let child;
try {
  const bundle = await readFile(build, 'utf8');
  const listener = 'app.listen(PORT, "0.0.0.0"';
  assert.ok(bundle.includes(listener), 'Expected server listener in build');
  await writeFile(server, bundle.replace(listener, 'app.listen(' + port + ', "127.0.0.1"')
    .replace('Server on :${PORT}', 'Server on :' + port));
  for (const [bytes, message] of [
    [Buffer.from('{"requests":[]}'), /Legacy JSON storage detected/],
    [Buffer.from('{"requests":['), /Legacy JSON storage detected/],
    [Buffer.from('SQLite format 3\0invalid bytes'), /damaged or uses an unsupported schema/],
    [Buffer.alloc(0), /damaged or is not a supported SQLite database/],
  ]) {
    const rejectedPath = join(cwd, 'rejected.sqlite');
    await writeFile(rejectedPath, bytes);
    const rejected = spawnSync(process.execPath, [server], {
      cwd, env: { ...env, SQLITE_PATH: rejectedPath, ADMIN_PASSWORD: password }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, message);
    assert.deepEqual(await readFile(rejectedPath), bytes);
  }
  const foreignPath = join(cwd, 'foreign.sqlite');
  const foreign = new DatabaseSync(foreignPath);
  foreign.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
  foreign.close();
  const foreignBytes = await readFile(foreignPath);
  const unsupported = spawnSync(process.execPath, [server], {
    cwd, env: { ...env, SQLITE_PATH: foreignPath, ADMIN_PASSWORD: password }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(unsupported.status, 1);
  assert.match(unsupported.stderr, /unsupported schema/);
  assert.deepEqual(await readFile(foreignPath), foreignBytes);
  console.log('PASS unsafe storage formats refused without modifying input');

  const empty = spawnSync(process.execPath, [server], { cwd, env, encoding: 'utf8', timeout: 5000 });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /ADMIN_PASSWORD is required/);
  console.log('PASS empty database without password');

  child = spawn(process.execPath, [server], {
    cwd, env: { ...env, ADMIN_PASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Startup timed out')), 5000);
    child.once('error', reject);
    child.once('exit', code => reject(new Error('Startup exit: ' + code)));
    child.stdout.on('data', chunk => {
      if (chunk.includes('Server on :' + port)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('close', () => clearTimeout(timer));
  });

  async function request(path, status, { method = 'GET', body, cookie } = {}) {
    const response = await fetch(base + '/api' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, status, method + ' ' + path.split('?')[0]);
    return { data: await response.json(), headers: response.headers };
  }

  const login = (email, password, status) => request('/login', status, {
    method: 'POST', body: { email, password },
  });
  const session = async email => (await login(email, password, 200)).headers.get('set-cookie').split(';')[0];
  const manager = await session(env.ADMIN_EMAIL);
  await request('/users', 403);
  const email = 'executor@example.test';
  const { data: executor } = await request('/users', 201, {
    method: 'POST', cookie: manager, body: { email, password, name: 'Synthetic', role: 'executor' },
  });
  const worker = await session(email);
  const { data: ticket } = await request('/requests', 201, {
    method: 'POST',
    body: { requester_name: 'Synthetic Requester', requester_email: 'requester@example.test',
      title: 'Synthetic Ticket', description: 'Synthetic Description' },
  });
  const path = '/requests/' + ticket.id;
  for (const route of ['', '/status-history', '/notifications']) {
    await request(path + route, 403, { cookie: worker });
  }
  const tokenQuery = '?accessToken=' + encodeURIComponent(ticket.access_token);
  await request(path + tokenQuery, 200);
  const { data: notifications } = await request(path + '/notifications' + tokenQuery, 200);
  assert.deepEqual(Object.keys(notifications[0]).sort(), ['id', 'request_id', 'sent_at']);
  const { data: assignment } = await request(path, 200, {
    method: 'PUT', cookie: manager, body: { status: 'assigned', assignee_id: executor.id },
  });
  assert.equal(assignment.assignee_id, executor.id);
  const { data: beforeUpdate } = await request(path, 200, { cookie: worker });
  const { data: updated } = await request(path, 200, {
    method: 'PUT', cookie: worker,
    body: { status: 'in_progress', manager_comment: 'Synthetic progress comment' },
  });
  const { data: afterUpdate } = await request(path, 200, { cookie: worker });
  const { data: workerTickets } = await request('/requests', 200, { cookie: worker });
  for (const response of [beforeUpdate, updated, afterUpdate, workerTickets.find(item => item.id === ticket.id)]) {
    assert.equal(response.requester_email, 'r*******r@example.test');
    assert.equal(Object.hasOwn(response, 'access_token'), false);
  }
  assert.deepEqual(updated, afterUpdate);
  assert.equal(updated.status, 'in_progress');
  assert.equal(updated.manager_comment, 'Synthetic progress comment');
  const { data: managerView } = await request(path, 200, { cookie: manager });
  assert.equal(managerView.requester_email, ticket.requester_email);
  assert.equal(managerView.access_token, ticket.access_token);
  await request(path, 403, { method: 'PUT', cookie: worker, body: { assignee_id: executor.id } });
  console.log('PASS authenticated startup, access, notifications and assignment');

  const dbFile = join(cwd, 'data.sqlite');
  const legacyId = ticket.id + 1;
  const archivedId = legacyId + 10;
  const legacyToken = 'synthetic-legacy-token';
  let legacyNotification;
  const seed = new DatabaseSync(dbFile);
  try {
    assert.equal(seed.prepare('PRAGMA user_version').get().user_version, 2);
    seed.exec('BEGIN IMMEDIATE');
    const copyRequest = seed.prepare(`
      INSERT INTO requests (
        id, requester_name, requester_email, title, description, status, manager_comment,
        assignee, created_at, updated_at, access_token
      )
      SELECT ?, requester_name, requester_email, title, description, ?, manager_comment,
             ?, created_at, updated_at, ? FROM requests WHERE id = ?
    `);
    copyRequest.run(legacyId, 'assigned', 'Former Executor', legacyToken, ticket.id);
    copyRequest.run(archivedId, 'closed', 'Former Executor', 'synthetic-archived-token', ticket.id);
    legacyNotification = seed.prepare(`
      INSERT INTO notifications (request_id, recipient_email, subject, body, sent_at)
      SELECT id, requester_email, title, requester_name || ' ' || access_token, created_at
      FROM requests WHERE id = ?
      RETURNING id, sent_at
    `).get(legacyId);
    seed.exec('COMMIT');
  } finally {
    seed.close();
  }

  const legacyPath = '/requests/' + legacyId;
  const { data: legacyView } = await request(legacyPath + '?accessToken=' + legacyToken, 200);
  assert.equal(legacyView.deadline_at, null);
  await request(legacyPath, 403, { cookie: worker });
  const { data: reassigned } = await request(legacyPath, 200, {
    method: 'PUT', cookie: manager, body: { assignee_id: executor.id },
  });
  assert.equal(reassigned.status, 'assigned');
  assert.equal(reassigned.assignee_id, executor.id);
  assert.equal(reassigned.assignee, 'Synthetic');
  const { data: assignedLegacy } = await request(legacyPath, 200, { cookie: worker });
  assert.equal(assignedLegacy.assignee_id, executor.id);

  const expectedNotifications = [{
    id: legacyNotification.id, request_id: legacyId, sent_at: legacyNotification.sent_at,
  }];
  for (const cookie of [manager, worker]) {
    const { data } = await request(legacyPath + '/notifications', 200, { cookie });
    assert.deepEqual(data, expectedNotifications);
  }
  const { data: legacyNotifications } = await request(
    legacyPath + '/notifications?accessToken=' + encodeURIComponent(legacyToken), 200,
  );
  assert.deepEqual(legacyNotifications, expectedNotifications);
  console.log('PASS legacy reassignment, executor access and legacy notification redaction');

  const { data: nextTicket } = await request('/requests', 201, {
    method: 'POST',
    body: { requester_name: 'Another Synthetic Requester', requester_email: 'another@example.test',
      title: 'After Archive', description: 'Synthetic Description' },
  });
  assert.equal(nextTicket.id, archivedId + 1);
  const { data: archivedTicket } = await request('/requests/' + archivedId, 200, { cookie: manager });
  assert.equal(archivedTicket.status, 'closed');
  console.log('PASS request IDs include archived requests');

  const unauthenticated = await request('/requests', 401);
  assert.deepEqual(Object.keys(unauthenticated.data), ['error']);
  const invalidToken = await request('/requests?accessToken=invalid-synthetic-token', 200);
  assert.deepEqual(invalidToken.data, []);
  const { data: tokenTickets } = await request('/requests' + tokenQuery, 200);
  assert.deepEqual(tokenTickets.map(item => item.id), [ticket.id]);
  assert.equal(tokenTickets[0].access_token, ticket.access_token);
  for (const foreignToken of [nextTicket.access_token, legacyToken, 'synthetic-archived-token']) {
    assert.ok(!JSON.stringify(tokenTickets).includes(foreignToken));
  }
  await request('/requests/' + nextTicket.id + tokenQuery, 403);
  await request('/requests/' + archivedId + tokenQuery, 403);
  console.log('PASS anonymous request list and single-ticket token scope');

  const respond = (status, body) => request(path + '/requester-response', status, {
    method: 'POST', body: { accessToken: ticket.access_token, ...body },
  });
  await respond(400, { comment: 'Too early' });
  await request(path, 400, {
    method: 'PUT', cookie: worker, body: { status: 'need_info', manager_comment: ' ' },
  });
  await request(path, 200, {
    method: 'PUT', cookie: worker, body: { status: 'need_info', manager_comment: 'Please provide details' },
  });
  await respond(403, { accessToken: nextTicket.access_token, comment: 'Wrong ticket' });
  for (const comment of [' ', {}, 'x'.repeat(5001)]) await respond(400, { comment });
  const requesterComment = 'Asset A & B <details> >';
  const { data: answered } = await respond(200, {
    comment: '  ' + requesterComment + '  ', manager_comment: 'Overwrite attempt', status: 'closed',
  });
  assert.equal(answered.status, 'need_info');
  assert.equal(answered.manager_comment, 'Please provide details');
  assert.equal(answered.requester_comment, requesterComment);
  const { data: resumed } = await request(path, 200, {
    method: 'PUT', cookie: worker,
    body: { status: 'in_progress', manager_comment: 'Work resumed', requester_comment: 'Overwrite attempt' },
  });
  assert.equal(resumed.status, 'in_progress');
  assert.equal(resumed.manager_comment, 'Work resumed');
  assert.equal(resumed.requester_comment, requesterComment);
  console.log('PASS need_info response, independent comments and manual resumption');

  for (let attempt = 0; attempt < 5; attempt++) await login(email, 'invalid', 401);
  const blocked = await login(email, password, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  console.log('PASS 429 and Retry-After');
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  await rm(cwd, { recursive: true, force: true });
}
