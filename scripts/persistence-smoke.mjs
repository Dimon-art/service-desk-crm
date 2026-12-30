import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { access, cp, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { publishDatabase } from '../database-files.ts';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const cwd = await mkdtemp(join(tmpdir(), 'crm-persistence-'));
const migration = fileURLToPath(new URL('../dist/migrate-json.cjs', import.meta.url));
const maintenance = fileURLToPath(new URL('../dist/sqlite-maintenance.cjs', import.meta.url));
const build = fileURLToPath(new URL('../dist/server.cjs', import.meta.url));
const port = 3004;
const base = 'http://127.0.0.1:' + port + '/api';
let child;
const now = '2025-10-01T00:00:00.000Z';
const session = randomUUID();
const salt = '1234567890abcdef1234567890abcdef';
const fixturePassword = randomUUID();
const passwordHash = salt + ':' + scryptSync(fixturePassword, salt, 64).toString('hex');

const active = {
  id: 7, requester_name: 'Synthetic Requester', requester_email: 'requester@example.test',
  requester_id: 9, title: 'Synthetic Active', description: 'Synthetic test data',
  status: 'need_info', manager_comment: 'Question & details', requester_comment: 'A & B <details>',
  assignee: 'Shared Name', assignee_id: 5, assigned_at: now, accepted_at: now,
  completed_at: null, confirmed_at: null, created_at: now, updated_at: now, access_token: randomUUID(),
  deadline_at: '2025-10-04T00:00:00.000Z',
};
const closed = {
  ...active, id: 41, title: 'Synthetic Archive', status: 'closed',
  completed_at: now, confirmed_at: now, access_token: randomUUID(),
};
const legacy = { ...active, id: 2, status: 'assigned', access_token: randomUUID() };
delete legacy.assignee_id;
delete legacy.deadline_at;
delete legacy.requester_comment;

const fixture = {
  requests: [active, legacy],
  archived_requests: [closed],
  users: [
    { id: 2, name: 'Synthetic Manager', email: 'manager@example.test', role: 'manager', password_hash: passwordHash, created_at: now },
    { id: 5, name: 'Shared Name', email: 'executor@example.test', role: 'executor', password_hash: passwordHash, created_at: now },
    { id: 9, name: 'Synthetic Requester', email: 'requester@example.test', role: 'requester', password_hash: passwordHash, created_at: now },
  ],
  sessions: [{ token: session, user_id: 2, created_at: now, expires_at: '2090-01-01T00:00:00.000Z' }],
  request_status_log: [{ id: 30, request_id: 41, status: 'closed', note: 'Synthetic closure', created_at: now }],
  notifications: [{ id: 12, request_id: 7, recipient_email: active.requester_email, subject: 'Synthetic notice', body: 'Synthetic body', sent_at: now }],
  escalations: [{ id: 8, request_id: 41, type: 'manual', status: 'closed', manager_note: 'Synthetic escalation', created_at: now, resolved_at: now }],
};

const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const migrate = (source, target) => spawnSync(process.execPath, [migration, source, target], {
  cwd, encoding: 'utf8', timeout: 10_000,
});
const maintain = (command, source, destination) => spawnSync(
  process.execPath, [maintenance, command, source, destination],
  { cwd, encoding: 'utf8', timeout: 10_000 },
);
const unchanged = (actual, expected, description) => assert.ok(isDeepStrictEqual(actual, expected), description);
const sqliteRows = (db, table) => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all().map(row => ({ ...row }));

async function assertAbsent(path) {
  await assert.rejects(access(path), { code: 'ENOENT' });
}

try {
  const source = join(cwd, 'source.json');
  const target = join(cwd, 'target.sqlite');
  await writeFile(source, JSON.stringify(fixture));
  const sourceHash = await digest(source);
  const migrated = migrate(source, target);
  assert.equal(migrated.status, 0, 'Object migration should succeed. ' + migrated.stderr.trim());
  assert.equal(await digest(source), sourceHash, 'Object JSON bytes should remain unchanged');
  const report = JSON.parse(migrated.stdout);
  assert.equal(report.status, 'verified');
  assert.deepEqual(report.counts, {
    requests: 2, archived_requests: 1, request_status_log: 1, escalations: 1, notifications: 1, users: 3, sessions: 1,
  });
  assert.equal(migrated.stderr.includes(session) || migrated.stdout.includes(session), false);
  await assertAbsent(target + '-wal');
  await assertAbsent(target + '-shm');

  const db = new DatabaseSync(target, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    for (const name of ['users', 'sessions', 'request_status_log', 'notifications', 'escalations']) {
      unchanged(sqliteRows(db, name), fixture[name], name + ' must preserve every stored field');
    }
    const normalizedLegacy = { ...legacy, assignee_id: null, requester_comment: null, deadline_at: null };
    unchanged(sqliteRows(db, 'requests'), [normalizedLegacy, active, closed], 'Active, legacy and archive data must survive');
  } finally {
    db.close();
  }
  console.log('PASS object migration preserves all entities and source checksum');

  const targetHash = await digest(target);
  assert.equal(migrate(source, target).status, 1);
  assert.equal(await digest(target), targetHash, 'Existing destination must remain byte-for-byte unchanged');
  assert.equal(migrate(source, source).status, 1);
  const hardAlias = join(cwd, 'hard-alias.sqlite');
  await link(source, hardAlias);
  assert.match(migrate(source, hardAlias).stderr, /same file/);
  const directoryAlias = join(cwd, 'directory-alias');
  await symlink(cwd, directoryAlias, 'junction');
  assert.match(migrate(source, join(directoryAlias, 'source.json')).stderr, /same file/);
  assert.equal(await digest(source), sourceHash);
  console.log('PASS existing destinations, identical paths, hard links and directory aliases refused');

  const arraySource = join(cwd, 'legacy.json');
  const arrayTarget = join(cwd, 'legacy.sqlite');
  const arrayTicket = { ...legacy };
  delete arrayTicket.access_token;
  await writeFile(arraySource, JSON.stringify([arrayTicket, closed]));
  const legacyHash = await digest(arraySource);
  const migratedArray = migrate(arraySource, arrayTarget);
  assert.equal(migratedArray.status, 0);
  assert.equal(JSON.parse(migratedArray.stdout).historicalUserReferences, 3);
  assert.equal(await digest(arraySource), legacyHash);
  const arrayDb = new DatabaseSync(arrayTarget, { readOnly: true });
  try {
    const rows = sqliteRows(arrayDb, 'requests');
    assert.equal(rows.length, 2);
    const { access_token: generated, ...normalized } = rows[0];
    assert.match(generated, /^[0-9a-f-]{36}$/);
    unchanged(normalized, { ...arrayTicket, assignee_id: null, requester_comment: null, deadline_at: null },
      'Legacy assignee display name must survive without a guessed ID');
    unchanged(rows[1], closed, 'Legacy closed request and token must be preserved');
  } finally {
    arrayDb.close();
  }
  console.log('PASS legacy array, absent fields and token initialization');

  const invalidCases = [
    ['broken-json', '{"requests":', /invalid syntax/],
    ['duplicate-key', '{"requests":[],"requests":[]}', /duplicate object key/],
    ['invalid-collection', { ...fixture, notifications: {} }, /expected an array/],
    ['unknown-collection', { ...fixture, extra: [] }, /unknown collection/],
    ['unknown-field', { ...fixture, requests: [{ ...active, extra: true }] }, /unknown field/],
    ['duplicate-id', { ...fixture, requests: [active, { ...active, access_token: randomUUID() }] }, /duplicate id/],
    ['missing-session-user', { ...fixture, sessions: [{ ...fixture.sessions[0], user_id: 20 }] }, /unknown user reference/],
    ['wrong-assignee-role', { ...fixture, requests: [{ ...active, assignee_id: 2 }] }, /not an executor/],
    ['missing-history-request', { ...fixture, request_status_log: [{ ...fixture.request_status_log[0], request_id: 44 }] }, /unknown request reference/],
    ['invalid-deadline', { ...fixture, requests: [{ ...active, deadline_at: '2025-09-30T23:59:59.999Z' }] }, /invalid deadline_at/],
    ['invalid-date', { ...fixture, requests: [{ ...active, updated_at: '2025-02-31T00:00:00Z' }] }, /invalid updated_at/],
  ];
  for (const [name, value, error] of invalidCases) {
    const badSource = join(cwd, name + '.json');
    const badTarget = join(cwd, name + '.sqlite');
    await writeFile(badSource, typeof value === 'string' ? value : JSON.stringify(value));
    const before = await digest(badSource);
    const result = migrate(badSource, badTarget);
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, error);
    await assertAbsent(badTarget);
    assert.equal(await digest(badSource), before);
  }
  const occupiedSidecar = join(cwd, 'occupied.sqlite');
  await writeFile(occupiedSidecar + '-wal', 'occupied');
  assert.equal(migrate(source, occupiedSidecar).status, 1);
  await assertAbsent(occupiedSidecar);
  assert.ok(!(await readdir(cwd)).some(name => name.startsWith('.crm-sqlite-stage-')));
  console.log('PASS malformed, ambiguous or inconsistent snapshots leave no destination');

  const cleanupResult = join(cwd, 'cleanup-result.sqlite');
  const cleanupFailure = join(cwd, 'cleanup-build-failure.sqlite');
  const originalCleanup = fs.rmSync;
  const originalWarn = console.warn;
  const warnings = [];
  let stagingDirectory;
  try {
    fs.rmSync = (name, options) => {
      if (name === stagingDirectory) throw new Error('Synthetic cleanup error');
      return originalCleanup(name, options);
    };
    syncBuiltinESMExports();
    console.warn = message => warnings.push(message);
    const published = await publishDatabase(target, cleanupResult, async staged => {
      stagingDirectory = dirname(staged);
      await cp(target, staged, { force: false, errorOnExist: true });
      return 'verified';
    });
    assert.equal(published, 'verified');
    assert.match(warnings[0], /^Database published/);
    assert.equal(await digest(cleanupResult), await digest(target));
    await assert.rejects(publishDatabase(target, cleanupResult, () => {
      throw new Error('Existing destination must prevent staging');
    }), /already exists/);
    await assert.rejects(publishDatabase(target, cleanupFailure, staged => {
      stagingDirectory = dirname(staged);
      throw new Error('Synthetic validation error');
    }), /Synthetic validation error/);
    assert.match(warnings[1], /unsuccessful publication/);
    await assertAbsent(cleanupFailure);
  } finally {
    fs.rmSync = originalCleanup;
    syncBuiltinESMExports();
    console.warn = originalWarn;
  }
  for (const name of await readdir(cwd)) {
    if (name.startsWith('.crm-sqlite-stage-')) await rm(join(cwd, name), { recursive: true, force: true });
  }
  console.log('PASS cleanup failure preserves successful publication and the original prepublication error');

  const bundle = await readFile(build, 'utf8');
  const server = join(cwd, 'server.cjs');
  const listener = 'app.listen(PORT, "0.0.0.0"';
  assert.ok(bundle.includes(listener));
  await writeFile(server, bundle.replace(listener, 'app.listen(' + port + ', "127.0.0.1"')
    .replace('Server on :${PORT}', 'Server on :' + port));

  const fixtureDist = join(cwd, 'dist');
  await mkdir(fixtureDist);
  await cp(join(dirname(build), 'public'), join(fixtureDist, 'public'), { recursive: true });
  const privateFiles = ['server.cjs', 'server.cjs.map', 'migrate-json.cjs', 'sqlite-maintenance.cjs'];
  for (const name of privateFiles) await cp(join(dirname(build), name), join(fixtureDist, name));

  const env = {
    ...process.env, SQLITE_PATH: target, NODE_ENV: 'production',
    NODE_PATH: join(dirname(build), '..', 'node_modules'),
  };
  delete env.ADMIN_PASSWORD;
  async function start(overrides = {}) {
    child = spawn(process.execPath, [server], { cwd, env: { ...env, ...overrides }, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server startup timed out')), 5000);
      child.once('error', reject);
      child.once('exit', code => reject(new Error('Server startup failed: ' + code)));
      child.once('close', () => clearTimeout(timeout));
      child.stdout.on('data', chunk => {
        if (chunk.includes('Server on :' + port)) {
          clearTimeout(timeout);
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

  async function login(email, password) {
    const response = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200, 'Synthetic manager must be able to log in');
    return {
      user: await response.json(),
      token: response.headers.get('set-cookie').split(';')[0].split('=')[1],
    };
  }

  const bootstrap = { SQLITE_PATH: arrayTarget, ADMIN_EMAIL: 'bootstrap@example.test', ADMIN_PASSWORD: fixturePassword };
  await start(bootstrap);
  const bootstrapped = await login(bootstrap.ADMIN_EMAIL, fixturePassword);
  assert.equal(bootstrapped.user.role, 'manager');
  assert.ok(bootstrapped.user.id > Math.max(active.requester_id, active.assignee_id));
  const previousArchive = await fetch(base + '/requests/' + closed.id, {
    headers: { Cookie: 'session=' + bootstrapped.token }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(previousArchive.status, 200);
  assert.equal((await previousArchive.json()).assignee_id, closed.assignee_id);
  await stop();
  const emptied = new DatabaseSync(arrayTarget);
  emptied.exec('DELETE FROM users');
  emptied.close();
  const rejectedBootstrap = spawnSync(process.execPath, [server], {
    cwd, env: { ...env, ...bootstrap }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(rejectedBootstrap.status, 1);
  assert.match(rejectedBootstrap.stderr, /no users after previous initialization/);
  console.log('PASS migrated legacy array boots without reusing historical IDs and cannot rebootstrap later');

  await start();
  const origin = new URL(base).origin;
  for (const route of ['/', '/create-request', '/?token=manager', '/?requestId=7&accessToken=synthetic']) {
    const response = await fetch(origin + route, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /id="root"/);
    const asset = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    assert.ok(asset);
    const js = await fetch(origin + asset, { signal: AbortSignal.timeout(5000) });
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    await js.arrayBuffer();
  }
  for (const name of privateFiles) {
    for (const prefix of ['/', '/dist/']) {
      const denied = await fetch(origin + prefix + name, { signal: AbortSignal.timeout(5000) });
      assert.equal(denied.status, 404, name);
      assert.equal(await denied.text(), 'Not Found');
    }
  }
  console.log('PASS production SPA routes and frontend resources work while private bundles are inaccessible');

  let sessionToken = session;
  async function api(path, status, body, authenticated = true) {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(authenticated ? { Cookie: 'session=' + sessionToken } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, status, path);
    return response.json();
  }

  const me = await api('/me', 200);
  assert.equal(me.id, 2, 'Migrated session must retain the manager relationship');
  const before = await api('/backup/export', 200);
  await api('/backup/import', 403, before, false);
  await api('/backup/import', 400, { ...before, sessions: {} });
  await api('/backup/import', 400, { ...before, requests: [{ ...active, extra: true }] });
  await api('/backup/import', 400, '{"requests":[],"requests":[]}');
  await api('/backup/import', 400, { ...before, notifications: [{ ...fixture.notifications[0], request_id: 999 }] });
  const [originalManager, ...staff] = before.users;
  const otherManager = { ...originalManager, id: 21, email: 'replacement@example.test' };
  const differentHash = salt + ':' + scryptSync(randomUUID(), salt, 64).toString('hex');
  for (const [users, message] of [
    [[{ ...originalManager, password_hash: 'malformed' }, ...staff], /invalid password_hash/],
    [[{ ...originalManager, password_hash: differentHash }, ...staff], /текущего руководителя/],
    [[{ ...originalManager, email: 'renamed@example.test' }, ...staff], /текущего руководителя/],
    [[{ ...originalManager, role: 'requester' }, otherManager, ...staff], /текущего руководителя/],
    [[otherManager, ...staff], /текущего руководителя/],
  ]) {
    const rejected = await api('/backup/import', 400, { ...before, users, sessions: [] });
    assert.match(rejected.error, message);
    unchanged(await api('/backup/export', 200), before, 'Rejected import must preserve users, sessions and requests');
  }
  unchanged(await api('/backup/export', 200), before, 'Validation failures must not overwrite existing data');

  const failure = new DatabaseSync(target);
  try {
    failure.exec(`
      CREATE TRIGGER reject_test_insert BEFORE INSERT ON notifications
      BEGIN SELECT RAISE(ABORT, 'synthetic import write failure'); END;
    `);
    const modified = { ...before, requests: before.requests.map(item => ({ ...item, title: 'Not committed' })) };
    await api('/backup/import', 500, modified);
    unchanged(await api('/backup/export', 200), before, 'Transactional import failure must restore all previous rows');
  } finally {
    failure.exec('DROP TRIGGER IF EXISTS reject_test_insert');
    failure.close();
  }
  await api('/backup/import', 200, before);
  unchanged(await api('/backup/export', 200), before, 'A valid round trip must preserve data without duplicates');
  await api('/backup/import', 200, { ...before, sessions: [] });
  await api('/me', 401);
  const renewed = await login(originalManager.email, fixturePassword);
  sessionToken = renewed.token;
  assert.equal(renewed.user.role, 'manager');
  const afterLogin = await api('/backup/export', 200);
  unchanged({ ...afterLogin, sessions: [] }, { ...before, sessions: [] },
    'A supported import must allow fresh login without changing the retained credentials');
  assert.equal(afterLogin.sessions.length, 1);
  console.log('PASS malformed or replaced credentials are rejected; accepted imports allow a fresh manager login');
  assert.equal(await digest(source), sourceHash);
  console.log('PASS migrated session and API import validation, rollback and round trip');

  const backupDirectory = join(cwd, 'backups');
  const writer = new DatabaseSync(target);
  let liveCopy;
  try {
    writer.exec('PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE);');
    writer.prepare('UPDATE requests SET manager_comment = ? WHERE id = ?')
      .run('Committed in WAL', active.id);
    writer.prepare('INSERT INTO request_status_log (request_id, status, note, created_at) VALUES (?, ?, ?, ?)')
      .run(active.id, active.status, 'WAL history entry', now);
    writer.prepare("UPDATE sqlite_sequence SET seq = 500 WHERE name = 'requests'").run();
    assert.ok((await stat(target + '-wal')).size > 32, 'Test needs actual pages in WAL');

    writer.exec('BEGIN IMMEDIATE');
    try {
      writer.prepare('UPDATE requests SET manager_comment = ? WHERE id = ?')
        .run('Uncommitted writer change', active.id);
      liveCopy = maintain('backup', target, backupDirectory);
      assert.equal(liveCopy.status, 0, 'Online backup must finish while a WAL writer is open. ' + liveCopy.stderr.trim());
    } finally {
      writer.exec('ROLLBACK');
    }
  } finally {
    writer.close();
  }

  const backupReport = JSON.parse(liveCopy.stdout);
  assert.equal(backupReport.status, 'verified');
  assert.match(backupReport.file, /^crm-\d{4}-\d{2}-\d{2}T.+\.sqlite$/);
  const backupFile = join(backupDirectory, backupReport.file);
  await assertAbsent(backupFile + '-wal');
  await assertAbsent(backupFile + '-shm');
  const backupHash = await digest(backupFile);
  const liveHash = await digest(target);
  const sourceDb = new DatabaseSync(target, { readOnly: true });
  const copyDb = new DatabaseSync(backupFile, { readOnly: true });
  try {
    const comment = copyDb.prepare('SELECT manager_comment FROM requests WHERE id = ?').get(active.id);
    assert.equal(comment.manager_comment, 'Committed in WAL');
    assert.equal(copyDb.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'requests'").get().seq, 500);
    for (const table of ['users', 'sessions', 'requests', 'request_status_log', 'notifications', 'escalations', 'sqlite_sequence']) {
      unchanged(sqliteRows(copyDb, table), sqliteRows(sourceDb, table), 'Backup must retain committed rows in ' + table);
    }
    assert.equal(copyDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(copyDb.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally {
    copyDb.close();
    sourceDb.close();
  }
  console.log('PASS SQLite backup includes committed WAL pages and excludes uncommitted writes');

  const secondCopy = maintain('backup', target, backupDirectory);
  assert.equal(secondCopy.status, 0);
  const secondName = JSON.parse(secondCopy.stdout).file;
  assert.notEqual(secondName, backupReport.file);
  assert.equal(await digest(backupFile), backupHash, 'A new backup must leave older backups unchanged');
  assert.equal(maintain('backup', target, cwd).status, 1, 'The backup directory must differ from the source directory');

  const restoredFile = join(cwd, 'restored.sqlite');
  const restored = maintain('restore', backupFile, restoredFile);
  assert.equal(restored.status, 0, 'Restore to a new file should succeed. ' + restored.stderr.trim());
  assert.equal(await digest(backupFile), backupHash, 'Restore must not change the source backup');
  assert.equal(await digest(target), liveHash, 'Restore must not change the live database');
  await assertAbsent(restoredFile + '-wal');
  await assertAbsent(restoredFile + '-shm');
  const restoreDb = new DatabaseSync(restoredFile, { readOnly: true });
  const originalCopy = new DatabaseSync(backupFile, { readOnly: true });
  try {
    assert.equal(restoreDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(restoreDb.prepare('PRAGMA foreign_key_check').all().length, 0);
    for (const name of ['users', 'sessions', 'requests', 'request_status_log', 'notifications', 'escalations', 'sqlite_sequence']) {
      unchanged(sqliteRows(restoreDb, name), sqliteRows(originalCopy, name), 'Restored rows differ in ' + name);
    }
  } finally {
    restoreDb.close();
    originalCopy.close();
  }
  const restoredHash = await digest(restoredFile);
  assert.equal(maintain('restore', backupFile, restoredFile).status, 1);
  assert.equal(maintain('restore', backupFile, target).status, 1);
  assert.equal(maintain('restore', backupFile, backupFile).status, 1);
  assert.equal(await digest(restoredFile), restoredHash);
  assert.equal(await digest(backupFile), backupHash);
  assert.equal(await digest(target), liveHash);

  const corruptCopy = join(backupDirectory, 'corrupt.sqlite');
  const corruptOutput = join(cwd, 'corrupt-output.sqlite');
  await writeFile(corruptCopy, (await readFile(backupFile)).subarray(0, 140));
  const corruptHash = await digest(corruptCopy);
  assert.equal(maintain('restore', corruptCopy, corruptOutput).status, 1);
  await assertAbsent(corruptOutput);
  assert.equal(await digest(corruptCopy), corruptHash);
  assert.deepEqual((await readdir(backupDirectory)).sort(), [backupReport.file, secondName, 'corrupt.sqlite'].sort());
  assert.ok(!(await readdir(cwd)).some(name => name.startsWith('.crm-sqlite-stage-')));
  console.log('PASS restore preserves data, references and ID sequences, and rejects corrupt or occupied destinations');

  // Reconstruct the version-one schema on its own synthetic database.
  const previous = join(cwd, 'version-one.sqlite');
  await writeFile(previous, await readFile(backupFile), { flag: 'wx' });
  const previousDb = new DatabaseSync(previous);
  try {
    previousDb.exec('BEGIN; ALTER TABLE requests DROP COLUMN deadline_at; PRAGMA user_version = 1; COMMIT;');
  } finally {
    previousDb.close();
  }
  const previousHash = await digest(previous);
  const refusal = spawnSync(process.execPath, [server], {
    cwd, env: { ...env, SQLITE_PATH: previous }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(refusal.status, 1);
  assert.match(refusal.stderr, /requires an explicit upgrade/);
  assert.equal(await digest(previous), previousHash);
  const upgradedPath = join(cwd, 'schema-v2.sqlite');
  const upgraded = maintain('restore', previous, upgradedPath);
  assert.equal(upgraded.status, 0, 'Upgrade using an isolated restored copy should succeed. ' + upgraded.stderr.trim());
  assert.equal(await digest(previous), previousHash);
  const unchangedV1 = new DatabaseSync(previous, { readOnly: true });
  const version2 = new DatabaseSync(upgradedPath, { readOnly: true });
  try {
    assert.equal(unchangedV1.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(version2.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(version2.prepare('PRAGMA foreign_key_check').all().length, 0);
    assert.equal(version2.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const requests = sqliteRows(unchangedV1, 'requests').map(row => ({ ...row, deadline_at: null }));
    unchanged(sqliteRows(version2, 'requests'), requests, 'Schema upgrade must preserve rows and leave deadlines unset');
    for (const table of ['users', 'sessions', 'request_status_log', 'notifications', 'escalations', 'sqlite_sequence']) {
      unchanged(sqliteRows(version2, table), sqliteRows(unchangedV1, table), 'SQLite upgrade must preserve ' + table);
    }
  } finally {
    version2.close();
    unchangedV1.close();
  }
  console.log('PASS schema upgrade preserves every entity in a new file without assigning SLA to old requests');
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  await rm(cwd, { recursive: true, force: true });
}
