import { closeSync, openSync, readSync } from 'node:fs';
import { backup, DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { DBStructure, Escalation, Notification, Request, RequestStatusLog, Session, User } from './storage-types';

const SCHEMA_VERSION = 2;
const PREVIOUS_VERSION = 1;
const APPLICATION_ID = 0x53444352;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0');
const STATUS = "'new','assigned','in_progress','need_info','completed','awaiting_confirmation','confirmed','closed'";

const DEADLINE_COLUMN = `deadline_at TEXT CHECK (
  deadline_at IS NULL OR (substr(deadline_at, -1) = 'Z' AND julianday(deadline_at) IS NOT NULL
    AND julianday(created_at) IS NOT NULL AND julianday(deadline_at) >= julianday(created_at))
)`;

const SCHEMA = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
    email TEXT NOT NULL UNIQUE CHECK (length(email) > 0),
    password_hash TEXT NOT NULL CHECK (length(password_hash) > 0),
    role TEXT NOT NULL CHECK (role IN ('manager','executor','requester')),
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE sessions (
    token TEXT PRIMARY KEY NOT NULL CHECK (length(token) > 0),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
    requester_name TEXT NOT NULL,
    requester_email TEXT NOT NULL,
    requester_id INTEGER CHECK (requester_id > 0),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (${STATUS})),
    manager_comment TEXT NOT NULL,
    requester_comment TEXT,
    assignee TEXT NOT NULL,
    assignee_id INTEGER CHECK (assignee_id > 0),
    assigned_at TEXT,
    accepted_at TEXT,
    completed_at TEXT,
    confirmed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ${DEADLINE_COLUMN},
    access_token TEXT NOT NULL UNIQUE CHECK (length(access_token) > 0)
  ) STRICT;
  CREATE INDEX requests_status ON requests(status, id);
  CREATE INDEX requests_assignee ON requests(assignee_id, status);
  CREATE INDEX requests_requester ON requests(requester_email, status);

  CREATE TABLE request_status_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
    request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN (${STATUS})),
    note TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX request_status_log_request ON request_status_log(request_id, id);

  CREATE TABLE escalations (
    id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
    request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    manager_note TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  ) STRICT;
  CREATE INDEX escalations_request ON escalations(request_id);

  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
    request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
    recipient_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    sent_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX notifications_request ON notifications(request_id, id);

  PRAGMA application_id = ${APPLICATION_ID};
  PRAGMA user_version = ${SCHEMA_VERSION};
`;

interface TableRows {
  users: User;
  sessions: Session;
  requests: Request;
  request_status_log: RequestStatusLog;
  escalations: Escalation;
  notifications: Notification;
}

type Table = keyof TableRows;
export const storageColumns: { [K in Table]: readonly (keyof TableRows[K] & string)[] } = {
  users: ['id', 'email', 'password_hash', 'role', 'name', 'created_at'],
  sessions: ['token', 'user_id', 'created_at', 'expires_at'],
  requests: ['id', 'requester_name', 'requester_email', 'requester_id', 'title', 'description', 'status',
    'manager_comment', 'requester_comment', 'assignee', 'assignee_id', 'assigned_at', 'accepted_at',
    'completed_at', 'confirmed_at', 'created_at', 'updated_at', 'access_token', 'deadline_at'],
  request_status_log: ['id', 'request_id', 'status', 'note', 'created_at'],
  escalations: ['id', 'request_id', 'type', 'status', 'manager_note', 'created_at', 'resolved_at'],
  notifications: ['id', 'request_id', 'recipient_email', 'subject', 'body', 'sent_at'],
};
const tables = Object.keys(storageColumns) as Table[];

function inspectFile(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new Error('Cannot open the configured storage path.');
  }

  try {
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const bytes = readSync(fd, header, 0, header.length, 0);
    if (bytes === header.length && header.equals(SQLITE_HEADER)) return true;
    if (/^[\s\uFEFF]*[\[{]/.test(header.toString('utf8'))) {
      throw new Error('Legacy JSON storage detected. Preserve the JSON file and run node dist/migrate-json.cjs <source.json> <new.sqlite> after building. For a new database, point SQLITE_PATH at a new path.');
    }
    throw new Error('Storage is damaged or is not a supported SQLite database.');
  } finally {
    closeSync(fd);
  }
}

function optionalColumns<T extends object, K extends keyof T>(row: T, ...keys: K[]): T {
  const result = { ...row };
  for (const key of keys) {
    if (result[key] === null) delete result[key];
  }
  return result;
}

export function openStorage(file: string, { readOnly = false, upgrade = false } = {}) {
  const existing = inspectFile(file);
  if (!existing) {
    if (readOnly) throw new Error('SQLite source does not exist.');
    // Refuse to initialize a file created by another process between inspection and open.
    closeSync(openSync(file, 'wx', 0o600));
  }
  const db = new DatabaseSync(file, { readOnly, enableForeignKeyConstraints: true });
  function transaction<T>(run: () => T, mode: 'IMMEDIATE' | 'DEFERRED' = 'IMMEDIATE'): T {
    db.exec(mode === 'IMMEDIATE' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const value = run();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  let version: number;
  function selectColumns(table: Table): string {
    if (table === 'requests' && version === PREVIOUS_VERSION) {
      return storageColumns.requests.map(field => field === 'deadline_at' ? 'NULL AS deadline_at' : field).join(', ');
    }
    return storageColumns[table].join(', ');
  }

  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (!existing) transaction(() => db.exec(SCHEMA));
    if (db.prepare('PRAGMA application_id').get()?.application_id !== APPLICATION_ID) {
      throw new Error('Unsupported SQLite application.');
    }
    version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (version !== SCHEMA_VERSION && version !== PREVIOUS_VERSION) {
      throw new Error('Unsupported SQLite schema version.');
    }
    for (const table of tables) {
      db.prepare(`SELECT ${selectColumns(table)} FROM ${table} LIMIT 0`);
    }
    checkIntegrity();
    if (version === PREVIOUS_VERSION && upgrade && !readOnly) {
      transaction(() => {
        db.exec(`ALTER TABLE requests ADD COLUMN ${DEADLINE_COLUMN}`);
        checkIntegrity();
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
      version = SCHEMA_VERSION;
    }
  } catch {
    db.close();
    throw new Error('SQLite storage is damaged or uses an unsupported schema. Preserve the file and use a verified database.');
  }
  if (version !== SCHEMA_VERSION && !readOnly) {
    db.close();
    throw new Error('SQLite schema version 1 requires an explicit upgrade. Use sqlite-maintenance.cjs restore to create a new database, then set SQLITE_PATH to it.');
  }
  try {
    if (!readOnly) db.exec('PRAGMA journal_mode = WAL');
  } catch {
    db.close();
    throw new Error('Could not enable WAL for the configured SQLite database.');
  }

  function selectAll<K extends Table>(table: K): TableRows[K][] {
    return db.prepare(`SELECT ${selectColumns(table)} FROM ${table}`).all().map(row => ({ ...row })) as unknown as TableRows[K][];
  }

  function values<K extends Table>(table: K, row: TableRows[K]): SQLInputValue[] {
    const data = row as unknown as Record<string, SQLInputValue | undefined>;
    return storageColumns[table].map(column => data[column] ?? null);
  }

  function insert<K extends Table>(table: K, row: TableRows[K]) {
    const fields = storageColumns[table];
    db.prepare(`INSERT INTO ${table} (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`)
      .run(...values(table, row));
  }

  function nextId(table: Exclude<Table, 'sessions'>): number {
    const sequence = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table)?.seq;
    const historical = table === 'users' ? db.prepare(
      'SELECT max(coalesce(max(assignee_id), 0), coalesce(max(requester_id), 0)) AS id FROM requests',
    ).get()?.id : 0;
    return Math.max(Number(sequence ?? 0), Number(historical ?? 0)) + 1;
  }

  function checkIntegrity(full = false) {
    const result = db.prepare(full ? 'PRAGMA integrity_check' : 'PRAGMA quick_check').all();
    if (result.length !== 1 || Object.values(result[0])[0] !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('SQLite integrity check failed.');
    }
  }

  return {
    transaction,
    insert,
    nextId,
    checkIntegrity,
    async backupTo(destination: string) {
      closeSync(openSync(destination, 'wx', 0o600));
      await backup(db, destination);
    },
    sealForPublication() {
      if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0 ||
          db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
        throw new Error('Could not make SQLite file independent of journal sidecars.');
      }
    },
    getSequences: () => db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name')
      .all().map(row => ({ ...row })),
    close: () => db.close(),

    hasUsers: () => Boolean(db.prepare('SELECT 1 FROM users LIMIT 1').get()),
    hasAllocatedUsers: () => Boolean(db.prepare(
      "SELECT 1 FROM sqlite_sequence WHERE name = 'users' AND seq > 0",
    ).get()),
    getUser: (id: number) => db.prepare('SELECT * FROM users WHERE id = ?').get(id) as unknown as User | undefined,
    getUserByEmail: (email: string) => db.prepare('SELECT * FROM users WHERE email = ?').get(email) as unknown as User | undefined,
    getSessionUser: (token: string, now: string) => {
      const row = db.prepare(
        'SELECT users.* FROM sessions JOIN users ON sessions.user_id = users.id WHERE sessions.token = ? AND julianday(sessions.expires_at) >= julianday(?)',
      ).get(token, now);
      return row ? row as unknown as User : null;
    },
    deleteSession: (token: string) => db.prepare('DELETE FROM sessions WHERE token = ?').run(token),
    // Request-side IDs remain as historical references after a user is deleted.
    deleteUser: (id: number) => db.prepare('DELETE FROM users WHERE id = ?').run(id),

    getActiveRequest(id: number): Request | undefined {
      const row = db.prepare("SELECT * FROM requests WHERE id = ? AND status <> 'closed'").get(id);
      return row && optionalColumns(row as unknown as Request, 'requester_comment');
    },

    updateRequest(request: Request) {
      const fields = storageColumns.requests.slice(1);
      db.prepare(`UPDATE requests SET ${fields.map(field => `${field} = ?`).join(', ')} WHERE id = ?`)
        .run(...values('requests', request).slice(1), request.id);
    },

    loadDatabase(): DBStructure {
      return transaction(() => {
        const requests = selectAll('requests').map(row => optionalColumns(row, 'requester_comment'));
        return {
          requests: requests.filter(row => row.status !== 'closed'),
          archived_requests: requests.filter(row => row.status === 'closed'),
          request_status_log: selectAll('request_status_log').map(row => optionalColumns(row, 'note')),
          escalations: selectAll('escalations').map(row => optionalColumns(row, 'manager_note')),
          notifications: selectAll('notifications'),
          users: selectAll('users'),
          sessions: selectAll('sessions'),
        };
      }, 'DEFERRED');
    },

    // Compatibility for the existing manager-only JSON import endpoint.
    // The caller opens a write transaction before authorizing and replacing rows.
    replaceSnapshot(snapshot: DBStructure) {
      if (snapshot.requests.some(row => row.status === 'closed') ||
          snapshot.archived_requests.some(row => row.status !== 'closed')) {
        throw new Error('Invalid request/archive partition.');
      }
      for (const table of [...tables].reverse()) db.exec(`DELETE FROM ${table}`);
      for (const user of snapshot.users) insert('users', user);
      for (const row of [...snapshot.requests, ...snapshot.archived_requests]) insert('requests', row);
      for (const row of snapshot.sessions) insert('sessions', row);
      for (const row of snapshot.request_status_log) insert('request_status_log', row);
      for (const row of snapshot.escalations) insert('escalations', row);
      for (const row of snapshot.notifications) insert('notifications', row);
    },
  };
}
