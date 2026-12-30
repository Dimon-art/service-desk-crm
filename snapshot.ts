import { randomUUID } from 'node:crypto';
import { storageColumns } from './storage';
import type { DBStructure } from './storage-types';

type Row = Record<string, unknown>;
type Collection = keyof DBStructure;
const collectionNames: readonly Collection[] = [
  'requests', 'archived_requests', 'request_status_log', 'escalations', 'notifications', 'users', 'sessions',
];
const statuses = new Set([
  'new', 'assigned', 'in_progress', 'need_info', 'completed', 'awaiting_confirmation', 'confirmed', 'closed',
]);
const dateFields = new Set([
  'assigned_at', 'accepted_at', 'completed_at', 'confirmed_at', 'created_at',
  'updated_at', 'sent_at', 'expires_at', 'resolved_at', 'deadline_at',
]);
const optionalText = new Set(['requester_comment', 'note', 'manager_note']);
const nullableFields = new Set([
  'assignee_id', 'requester_id', 'assigned_at', 'accepted_at', 'completed_at', 'confirmed_at', 'resolved_at', 'deadline_at',
]);

export class SnapshotError extends Error {}

function fail(location: string, reason: string): never {
  throw new SnapshotError(location + ': ' + reason);
}

function isObject(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isScryptPasswordHash(value: unknown): value is string {
  return typeof value === 'string' && value.length === 161 && /^[0-9a-f]{32}:[0-9a-f]{128}$/i.test(value);
}

export function isIsoTimestamp(value: string): boolean {
  const match = /^([0-9]{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const date = new Date(value.slice(0, 10) + 'T00:00:00Z');
  return date.toISOString().startsWith(value.slice(0, 10) + 'T');
}

function normalizeRow(input: unknown, collection: Collection, index: number, legacy: boolean): Row {
  const location = collection + '[' + index + ']';
  if (!isObject(input)) fail(location, 'expected an object');
  const table = collection === 'archived_requests' ? 'requests' : collection;
  const allowed: readonly string[] = storageColumns[table];
  if (Object.keys(input).some(key => !allowed.includes(key))) fail(location, 'contains an unknown field');

  const row: Row = {};
  for (const field of allowed) {
    let value = input[field];
    if (value === undefined && nullableFields.has(field)) value = null;
    if (legacy && table === 'requests' && value === undefined) {
      if (field === 'assignee' || field === 'manager_comment') value = '';
      if (field === 'access_token') value = randomUUID();
    }
    if (value === undefined && optionalText.has(field)) continue;
    if (value === null && nullableFields.has(field)) {
      row[field] = null;
      continue;
    }
    if (field === 'id' || field.endsWith('_id')) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        fail(location, 'invalid ' + field);
      }
    } else {
      if (typeof value !== 'string' || /[\u0000\uD800-\uDFFF]/u.test(value)) {
        fail(location, 'invalid ' + field);
      }
      if (dateFields.has(field) && !isIsoTimestamp(value)) fail(location, 'invalid ' + field);
      if (field === 'password_hash' && !isScryptPasswordHash(value)) fail(location, 'invalid password_hash');
      if (['token', 'access_token', 'email'].includes(field) && !value.trim()) {
        fail(location, 'empty ' + field);
      }
    }
    row[field] = value;
  }

  if (table === 'requests' && typeof row.deadline_at === 'string') {
    const date = new Date(row.deadline_at);
    const utc = date.toISOString();
    if (!/^\d{4}-/.test(utc) || date.getTime() < Date.parse(row.created_at as string)) {
      fail(location, 'invalid deadline_at');
    }
    row.deadline_at = utc;
  }

  if ((table === 'requests' || table === 'request_status_log') && !statuses.has(row.status as string)) {
    fail(location, 'unsupported request status');
  }
  if (table === 'users' && !['manager', 'executor', 'requester'].includes(row.role as string)) {
    fail(location, 'unsupported user role');
  }
  return row;
}

function unique(rows: Row[], field: string, location: string) {
  const entries = new Set<unknown>();
  for (const row of rows) {
    if (entries.has(row[field])) fail(location, 'duplicate ' + field);
    entries.add(row[field]);
  }
  return entries;
}

export function validateSnapshot(input: unknown, legacy: boolean): DBStructure {
  const fromArray = legacy && Array.isArray(input);
  const source = fromArray ? { requests: input } : input;
  if (!isObject(source)) fail('snapshot', 'expected an object or supported legacy array');
  if (Object.keys(source).some(key => !collectionNames.some(collection => collection === key))) {
    fail('snapshot', 'contains an unknown collection');
  }

  const collections = {} as Record<Collection, Row[]>;
  for (const key of collectionNames) {
    const value = source[key];
    const rows = value === undefined && legacy && key !== 'requests' ? [] : value;
    if (!Array.isArray(rows)) fail(key, 'expected an array');
    collections[key] = rows.map((row, index) => normalizeRow(row, key, index, legacy));
  }
  if (fromArray) {
    collections.archived_requests = collections.requests.filter(row => row.status === 'closed');
    collections.requests = collections.requests.filter(row => row.status !== 'closed');
  }
  if (collections.requests.some(row => row.status === 'closed') ||
      collections.archived_requests.some(row => row.status !== 'closed')) {
    fail('requests', 'status conflicts with active/archive collection');
  }

  const requests = [...collections.requests, ...collections.archived_requests];
  const requestIds = unique(requests, 'id', 'requests and archive');
  unique(requests, 'access_token', 'requests and archive');
  const users = collections.users;
  const userIds = unique(users, 'id', 'users');
  unique(users, 'email', 'users');
  unique(collections.sessions, 'token', 'sessions');
  if (collections.sessions.some(row => !userIds.has(row.user_id))) fail('sessions', 'unknown user reference');
  for (const key of ['request_status_log', 'notifications', 'escalations'] as const) {
    unique(collections[key], 'id', key);
    if (collections[key].some(row => !requestIds.has(row.request_id))) fail(key, 'unknown request reference');
  }

  // User deletion in the application deliberately preserves historical IDs on requests.
  // Keep those IDs intact; a missing user never becomes an assignment to another user.
  const usersById = new Map(users.map(row => [row.id, row]));
  for (const request of requests) {
    const assignee = usersById.get(request.assignee_id);
    if (assignee && assignee.role !== 'executor') fail('requests and archive', 'assignee reference is not an executor');
  }

  if (!legacy && !users.some(row => row.role === 'manager')) {
    fail('users', 'at least one manager is required for online import');
  }
  return collections as unknown as DBStructure;
}

// JSON.parse keeps the last occurrence of duplicate keys. Walk the already valid
// JSON tokens first so a snapshot with repeated keys cannot silently lose fields.
export function parseSnapshotJson(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail('JSON', 'invalid syntax');
  }
  const stack: (Set<string> | null)[] = [];
  const tokens = /"(?:[^"\\]|\\.)*"|[\[\]{}]/gs;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token === '{') stack.push(new Set<string>());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else {
      const end = match.index + token.length;
      const keys = stack.at(-1);
      if (!keys || !/^\s*:/.test(text.slice(end))) continue;
      const key: string = JSON.parse(token);
      if (keys.has(key)) fail('JSON', 'duplicate object key');
      keys.add(key);
    }
  }
  return parsed;
}
