import { linkSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DBStructure } from './storage-types';

export class DatabaseFileError extends Error {}

function refuseExisting(path: string, sourceStat: ReturnType<typeof statSync>) {
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const targetStat = statIfExists(path);
  if (targetStat && targetStat.dev === sourceStat.dev && targetStat.ino === sourceStat.ino) {
    throw new DatabaseFileError('Source and target refer to the same file.');
  }
  throw new DatabaseFileError('Target path or SQLite sidecar already exists.');
}

function statIfExists(path: string) {
  try {
    return statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Keep staging and destination on the same filesystem. The hard link publishes
// the validated database atomically and cannot overwrite an existing path.
export async function publishDatabase<T>(
  source: string,
  targetArg: string,
  build: (staged: string) => T | Promise<T>,
) {
  const sourceStat = statSync(source);
  if (!sourceStat.isFile()) throw new DatabaseFileError('Source must be a regular file.');
  const absoluteTarget = resolve(targetArg);
  const parent = realpathSync(dirname(absoluteTarget));
  const target = join(parent, basename(absoluteTarget));
  const checkTarget = () => {
    for (const suffix of ['', '-wal', '-shm', '-journal']) refuseExisting(target + suffix, sourceStat);
  };
  checkTarget();

  const staging = mkdtempSync(join(parent, '.crm-sqlite-stage-'));
  let published = false;
  try {
    const staged = join(staging, 'database.sqlite');
    const result = await build(staged);
    if (hasSQLiteSidecars(staged)) throw new DatabaseFileError('Staged database still has journal sidecars.');
    checkTarget();
    linkSync(staged, target);
    published = true;
    return result;
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      console.warn(published
        ? 'Database published, but temporary directory cleanup failed.'
        : 'Temporary directory cleanup failed after unsuccessful publication.');
    }
  }
}

export function hasSQLiteSidecars(file: string) {
  return ['-wal', '-shm', '-journal'].some(suffix => {
    try {
      lstatSync(file + suffix);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  });
}

function sortSnapshot(snapshot: DBStructure) {
  const byId = <T extends { id: number }>(items: T[]) => [...items].sort((a, b) => a.id - b.id);
  return {
    requests: byId(snapshot.requests),
    archived_requests: byId(snapshot.archived_requests),
    request_status_log: byId(snapshot.request_status_log),
    escalations: byId(snapshot.escalations),
    notifications: byId(snapshot.notifications),
    users: byId(snapshot.users),
    sessions: [...snapshot.sessions].sort((a, b) => a.token < b.token ? -1 : a.token > b.token ? 1 : 0),
  };
}

export function snapshotsMatch(left: DBStructure, right: DBStructure) {
  return isDeepStrictEqual(sortSnapshot(left), sortSnapshot(right));
}
