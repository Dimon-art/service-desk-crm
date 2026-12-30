import { isRequestOverdue } from '../src/requestSla.ts';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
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
  ...process.env, SQLITE_PATH: join(cwd, 'data.sqlite'), NODE_ENV: 'production', ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: password,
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
      deadline_at: '2099-01-01T00:00:00.000Z',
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
  assert.equal(Date.parse(ticket.deadline_at) - Date.parse(ticket.created_at), 72 * 60 * 60 * 1000);
  assert.equal(ticket.deadline_at, new Date(Date.parse(ticket.created_at) + 72 * 60 * 60 * 1000).toISOString());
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

  const initialDeadline = ticket.deadline_at;
  const deadlineChoices = [36, 48].map(hours => new Date(Date.parse(ticket.created_at) + hours * 3600000).toISOString());
  const [deadlineCandidate] = deadlineChoices;
  for (const cookie of [worker, requester]) {
    await request(path, 403, {
      method: 'PUT', cookie, body: { deadline_at: deadlineCandidate, expectedUpdatedAt: assigned.updated_at },
    });
  }
  await respond(403, { deadline_at: deadlineCandidate });
  await request(path, 400, { method: 'PUT', cookie: manager, body: { deadline_at: deadlineCandidate } });
  for (const deadline_at of ['2026-02-31T12:00:00Z', '2026-01-01T24:00:00Z', '2030-01-01T12:00', null,
    new Date(Date.parse(ticket.created_at) - 1).toISOString()]) {
    await request(path, 400, {
      method: 'PUT', cookie: manager, body: { deadline_at, expectedUpdatedAt: assigned.updated_at },
    });
  }

  const deadlineUpdates = await Promise.all(deadlineChoices.map(deadline_at => fetch(base + path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: manager },
    body: JSON.stringify({ deadline_at: deadline_at.replace('Z', '+00:00'), expectedUpdatedAt: assigned.updated_at }),
    signal: AbortSignal.timeout(5000),
  })));
  assert.deepEqual(deadlineUpdates.map(response => response.status).sort(), [200, 409]);
  const deadlineWinner = await deadlineUpdates.find(response => response.ok).json();
  const deadline = deadlineWinner.deadline_at;
  assert.ok(deadlineChoices.includes(deadline));
  assert.equal((await request(path, 200, { cookie: worker })).data.deadline_at, deadline);
  assert.equal((await request(path + tokenQuery, 200)).data.deadline_at, deadline);
  const deadlineHistoryPath = path + '/status-history' + tokenQuery;
  const { data: deadlineHistory } = await request(deadlineHistoryPath, 200);
  const deadlineEntries = deadlineHistory.filter(entry => entry.note?.startsWith('Срок изменён:'));
  assert.equal(deadlineEntries.length, 1);
  const { data: managerProfile } = await request('/me', 200, { cookie: manager });
  assert.ok(deadlineEntries[0].note.includes(initialDeadline));
  assert.ok(deadlineEntries[0].note.includes(deadline));
  assert.ok(deadlineEntries[0].note.includes('ID ' + managerProfile.id));
  assert.equal(deadlineEntries[0].created_at, deadlineWinner.updated_at);
  const atDeadline = Date.parse(deadline);
  assert.equal(isRequestOverdue(deadlineWinner, atDeadline - 1), false);
  assert.equal(isRequestOverdue(deadlineWinner, atDeadline), false);
  assert.equal(isRequestOverdue(deadlineWinner, atDeadline + 1), true);
  assert.equal(isRequestOverdue({ ...deadlineWinner, deadline_at: null }, atDeadline + 1), false);
  assert.equal((await dashboard(worker)).requests.filter(item => isRequestOverdue(item, atDeadline + 1)).length, 1);
  console.log('PASS server-calculated 72 hours, role checks, deadline validation, audit and stale SLA writes');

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
  assert.equal(requested.deadline_at, deadline);
  assert.equal(isRequestOverdue(requested, atDeadline + 1), true);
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
  assert.equal(information.deadline_at, deadline);

  const historyPath = path + '/status-history' + tokenQuery;
  const notificationPath = path + '/notifications' + tokenQuery;
  const { data: historyBeforeFailure } = await request(historyPath, 200);
  const { data: notificationsBeforeFailure } = await request(notificationPath, 200);
  const fault = new DatabaseSync(join(cwd, 'data.sqlite'));
  try {
    fault.exec(`
      CREATE TRIGGER reject_test_update BEFORE UPDATE ON requests
      BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;
    `);
    await request(path, 500, {
      method: 'PUT', cookie: worker,
      body: { status: 'in_progress', expectedUpdatedAt: information.updated_at },
    });
    await request(path, 500, {
      method: 'PUT', cookie: manager,
      body: { deadline_at: initialDeadline, expectedUpdatedAt: information.updated_at },
    });
    assert.deepEqual((await request(path + tokenQuery, 200)).data, information);
    assert.deepEqual((await request(historyPath, 200)).data, historyBeforeFailure);
    assert.deepEqual((await request(notificationPath, 200)).data, notificationsBeforeFailure);
  } finally {
    fault.exec('DROP TRIGGER IF EXISTS reject_test_update');
    fault.close();
  }
  console.log('PASS failed request write rolls back status history and notification');

  const options = {
    method: 'PUT', cookie: worker,
    body: { status: 'in_progress', expectedUpdatedAt: information.updated_at },
  };
  const competing = await Promise.all(['Concurrent A', 'Concurrent B'].map(manager_comment => {
    return fetch(base + path, {
      method: options.method,
      headers: { 'Content-Type': 'application/json', Cookie: options.cookie },
      body: JSON.stringify({ ...options.body, manager_comment }),
      signal: AbortSignal.timeout(5000),
    });
  }));
  assert.deepEqual(competing.map(response => response.status).sort(), [200, 409]);
  const winner = await competing.find(response => response.ok).json();
  assert.deepEqual((await request(path, 200, { cookie: worker })).data, winner);
  const { data: historyAfterRace } = await request(historyPath, 200);
  assert.equal(historyAfterRace.length, historyBeforeFailure.length + 1);
  console.log('PASS same-version concurrent updates allow one writer');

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
  await request(path, 404, {
    method: 'PUT', cookie: manager, body: { deadline_at: initialDeadline, expectedUpdatedAt: confirmed.updated_at },
  });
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
  assert.equal(archived.deadline_at, deadline);
  assert.equal(isRequestOverdue(archived, atDeadline + 1), false);
  assert.equal(afterManager.requests.filter(item => isRequestOverdue(item, atDeadline + 1)).length, 0);
  assert.equal(archived.manager_comment, result);
  assert.equal(archived.requester_comment, answer);
  const { data: archive } = await request('/archived-requests', 200, { cookie: manager });
  assert.deepEqual(archive.find(item => item.id === ticket.id), archived);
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
