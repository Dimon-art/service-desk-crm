import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = await mkdtemp(join(tmpdir(), 'crm-workflow-'));
const server = join(cwd, 'server.cjs');
const port = 3002;
const base = 'http://127.0.0.1:' + port + '/api';
const password = 'synthetic-workflow-password';
const adminEmail = 'manager@example.test';
const executorEmail = 'executor@example.test';
const env = {
  ...process.env, NODE_ENV: 'production', ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: password,
  NODE_PATH: fileURLToPath(new URL('../node_modules', import.meta.url)),
};
let child;

async function start() {
  child = spawn(process.execPath, [server], { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Startup timed out')), 5000);
    child.once('error', reject);
    child.once('exit', code => reject(new Error('Startup exit: ' + code)));
    child.once('close', () => clearTimeout(timer));
    child.stdout.on('data', chunk => {
      if (chunk.includes('Server on :' + port)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

async function stop() {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
}

async function request(path, status, { method = 'GET', body, cookie } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, status, method + ' ' + path.split('?')[0]);
  return { data: await response.json(), headers: response.headers };
}

async function session(email) {
  const { headers } = await request('/login', 200, { method: 'POST', body: { email, password } });
  return headers.get('set-cookie').split(';')[0];
}

async function createTicket(title) {
  const { data } = await request('/requests', 201, {
    method: 'POST', body: {
      title, requester_name: 'Synthetic Requester',
      requester_email: 'requester@example.test', description: 'Synthetic workflow request',
    },
  });
  return data;
}

try {
  const bundle = await readFile(new URL('../dist/server.cjs', import.meta.url), 'utf8');
  const listener = 'app.listen(PORT, "0.0.0.0"';
  assert.ok(bundle.includes(listener), 'Expected server listener in build');
  await writeFile(server, bundle.replace(listener, 'app.listen(' + port + ', "127.0.0.1"')
    .replace('Server on :${PORT}', 'Server on :' + port));
  await start();

  const manager = await session(adminEmail);
  const { data: executor } = await request('/users', 201, {
    method: 'POST', cookie: manager,
    body: { name: 'Synthetic Executor', email: executorEmail, password, role: 'executor' },
  });
  const worker = await session(executorEmail);
  const ticket = await createTicket('Workflow ticket');
  const legacy = await createTicket('Legacy ticket');
  const path = '/requests/' + ticket.id;
  const tokenQuery = '?accessToken=' + encodeURIComponent(ticket.access_token);
  const legacyPath = '/requests/' + legacy.id + '?accessToken=' + encodeURIComponent(legacy.access_token);
  assert.equal(Object.hasOwn((await request(legacyPath, 200)).data, 'requester_comment'), false);

  async function update(cookie, status, fields = {}) {
    const { data } = await request(path, 200, { method: 'PUT', cookie, body: { status, ...fields } });
    assert.equal(data.status, status);
    return data;
  }

  async function respond(expected, fields) {
    return (await request(path + '/requester-response', expected, {
      method: 'POST', body: { accessToken: ticket.access_token, ...fields },
    })).data;
  }

  const requesterEmail = 'requester@example.test';
  await request('/users', 201, {
    method: 'POST', cookie: manager,
    body: { name: 'Synthetic Requester', email: requesterEmail, password, role: 'requester' },
  });
  const requester = await session(requesterEmail);
  await request(path, 200, { cookie: requester });
  await request(path, 403, { method: 'PUT', cookie: requester, body: { status: 'assigned' } });
  await request(path, 400, { method: 'PUT', cookie: manager, body: { status: 'closed' } });

  await request('/dashboard', 401);
  const dashboard = async cookie => (await request('/dashboard', 200, { cookie })).data;
  const beforeManager = await dashboard(manager);
  assert.equal(beforeManager.requests.length, 2);
  assert.equal(beforeManager.archivedCount, 0);
  assert.equal(beforeManager.team.length, 2);
  for (const member of beforeManager.team) assert.deepEqual(Object.keys(member).sort(), ['id', 'name', 'role']);
  assert.deepEqual((await dashboard(worker)).requests, []);

  const assigned = await update(manager, 'assigned', { assignee_id: executor.id });
  assert.equal(assigned.assignee_id, executor.id);
  const assignedDashboard = await dashboard(worker);
  assert.deepEqual(assignedDashboard.requests.map(item => item.id), [ticket.id]);
  assert.equal(Object.hasOwn(assignedDashboard.requests[0], 'access_token'), false);
  assert.notEqual(assignedDashboard.requests[0].requester_email, ticket.requester_email);
  assert.deepEqual(assignedDashboard.team, []);
  assert.deepEqual(assignedDashboard.archivedRequests, []);

  const diagnostic = 'Started equipment diagnostics';
  await update(worker, 'in_progress', { manager_comment: diagnostic });
  for (const fields of [{}, { manager_comment: diagnostic }]) {
    await request(path, 400, {
      method: 'PUT', cookie: worker, body: { status: 'need_info', ...fields },
    });
  }
  const { data: formSnapshot } = await request(path, 200, { cookie: worker });
  const newerDiagnostic = 'Manager updated the diagnostics after the form loaded';
  const interveningUpdate = await update(manager, 'in_progress', {
    manager_comment: newerDiagnostic, expectedUpdatedAt: formSnapshot.updated_at,
  });
  assert.notEqual(interveningUpdate.updated_at, formSnapshot.updated_at);
  await request(path, 409, {
    method: 'PUT', cookie: worker,
    body: { status: 'need_info', manager_comment: 'Stale draft', expectedUpdatedAt: formSnapshot.updated_at },
  });
  const { data: afterConflict } = await request(path, 200, { cookie: manager });
  assert.deepEqual(afterConflict, interveningUpdate);
  console.log('PASS stale form rejected after intervening write without overwriting it');
  const { data: beforeQuestion } = await request(path + tokenQuery, 200);
  assert.equal(beforeQuestion.status, 'in_progress');
  assert.equal(beforeQuestion.manager_comment, newerDiagnostic);
  await respond(400, { decision: 'confirmed' });
  const question = 'Please provide the asset number';
  const answer = 'Asset 42 & 43 > <button type="button">Test</button>';
  const requested = await update(worker, 'need_info', {
    manager_comment: question, expectedUpdatedAt: beforeQuestion.updated_at,
  });
  assert.equal(requested.manager_comment, question);
  for (const { query, cookie } of [{ query: tokenQuery }, { query: '', cookie: worker }]) {
    const { data } = await request(path + query, 200, { cookie });
    assert.equal(data.status, 'need_info');
    assert.equal(data.manager_comment, question);
  }
  await respond(400, { decision: 'rejected' });
  await respond(409, { comment: answer, expectedUpdatedAt: beforeQuestion.updated_at });
  const information = await respond(200, { comment: answer, status: 'closed' });
  assert.equal(information.status, 'need_info');
  assert.equal(information.manager_comment, question);
  assert.equal(information.requester_comment, answer);

  await update(worker, 'in_progress');
  await update(worker, 'completed', { manager_comment: 'First result' });
  await request(path, 403, {
    method: 'PUT', cookie: worker, body: { status: 'awaiting_confirmation' },
  });
  await update(manager, 'awaiting_confirmation');
  for (const [cookie, status] of [[worker, 'confirmed'], [worker, 'in_progress'], [requester, 'confirmed']]) {
    await request(path, 403, { method: 'PUT', cookie, body: { status } });
  }
  for (const accessToken of ['invalid-workflow-token', legacy.access_token]) {
    await respond(403, { accessToken, decision: 'confirmed' });
  }
  await respond(400, { decision: 'closed', status: 'closed' });
  await respond(400, { status: 'closed' });
  assert.equal((await request(path + tokenQuery, 200)).data.status, 'awaiting_confirmation');

  const rejected = await respond(200, { decision: 'rejected', status: 'closed', comment: 'Ignored' });
  assert.equal(rejected.status, 'in_progress');
  assert.equal(rejected.manager_comment, 'First result');
  assert.equal(rejected.requester_comment, answer);
  const result = 'Final synthetic result';
  await update(worker, 'completed', { manager_comment: result });
  await update(manager, 'awaiting_confirmation');
  const confirmed = await respond(200, { decision: 'confirmed' });
  assert.equal(confirmed.status, 'confirmed');
  assert.ok(confirmed.confirmed_at);
  assert.equal(confirmed.manager_comment, result);
  assert.equal(confirmed.requester_comment, answer);
  await request(path, 403, { method: 'PUT', cookie: worker, body: { status: 'closed' } });
  await update(manager, 'closed');
  const afterManager = await dashboard(manager);
  assert.equal(afterManager.requests.length, beforeManager.requests.length - 1);
  assert.equal(afterManager.archivedCount, beforeManager.archivedCount + 1);
  assert.equal(afterManager.requests.length + afterManager.archivedCount,
    beforeManager.requests.length + beforeManager.archivedCount);
  assert.deepEqual(afterManager.archivedRequests.map(item => item.id), [ticket.id]);
  const afterWorker = await dashboard(worker);
  assert.deepEqual(afterWorker.requests, []);
  assert.equal(afterWorker.archivedCount, 1);
  assert.deepEqual(afterWorker.archivedRequests, []);
  await request('/users', 201, {
    method: 'POST', cookie: manager,
    body: { name: 'Other Executor', email: 'second@example.test', password, role: 'executor' },
  });
  const otherWorker = await session('second@example.test');
  const otherDashboard = await dashboard(otherWorker);
  assert.deepEqual(otherDashboard.requests, []);
  assert.equal(otherDashboard.archivedCount, 0);
  assert.deepEqual(otherDashboard.team, []);
  await request('/logout', 200, { method: 'POST', cookie: otherWorker });
  await request('/dashboard', 401, { cookie: otherWorker });
  console.log('PASS dashboard scope and counts, conflict protection and logged-out session');

  await respond(404, { decision: 'confirmed' });

  const { data: archived } = await request(path + tokenQuery, 200);
  assert.equal(archived.status, 'closed');
  assert.equal(archived.manager_comment, result);
  assert.equal(archived.requester_comment, answer);
  const { data: archive } = await request('/archived-requests', 200, { cookie: manager });
  assert.deepEqual(archive.find(item => item.id === ticket.id), archived);
  const historyPath = path + '/status-history' + tokenQuery;
  const { data: history } = await request(historyPath, 200);
  assert.ok(history.some(entry => entry.status === 'confirmed' && entry.note === 'Заявитель подтвердил'));
  assert.ok(history.some(entry => entry.status === 'in_progress' && entry.note === 'Заявитель вернул в работу'));
  console.log('PASS complete workflow, action restrictions and archive');

  await stop();
  await start();
  assert.deepEqual((await request(path + tokenQuery, 200)).data, archived);
  assert.deepEqual((await request(historyPath, 200)).data, history);
  const { data: oldTicket } = await request(legacyPath, 200);
  assert.equal(oldTicket.id, legacy.id);
  assert.equal(Object.hasOwn(oldTicket, 'requester_comment'), false);
  console.log('PASS persistence after restart and compatibility without requester_comment');
} finally {
  await stop();
  await rm(cwd, { recursive: true, force: true });
}
