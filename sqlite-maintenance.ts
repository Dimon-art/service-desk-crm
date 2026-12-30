import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseFileError, hasSQLiteSidecars, publishDatabase, snapshotsMatch } from './database-files';
import { openStorage } from './storage';

function backupPath(source: string, directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = realpathSync(directory);
  const sourceParent = statSync(dirname(source));
  const backupParent = statSync(parent);
  if (sourceParent.dev === backupParent.dev && sourceParent.ino === backupParent.ino) {
    throw new DatabaseFileError('Use a backup directory separate from the source database directory.');
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(parent, 'crm-' + timestamp + '-' + randomUUID() + '.sqlite');
}

async function copyDatabase(command: 'backup' | 'restore', sourceArg: string, output: string) {
  const source = realpathSync(sourceArg);
  if (!statSync(source).isFile()) throw new DatabaseFileError('Source must be a regular SQLite file.');
  if (command === 'restore' && hasSQLiteSidecars(source)) {
    throw new DatabaseFileError('Restore requires a standalone backup without SQLite sidecars.');
  }
  const target = command === 'backup' ? backupPath(source, output) : output;
  const original = openStorage(source, { readOnly: true });
  let counts: Record<string, number>;
  try {
    const expected = command === 'restore' ? original.loadDatabase() : undefined;
    const sequences = expected ? original.getSequences() : undefined;
    counts = await publishDatabase(source, target, async staged => {
      await original.backupTo(staged);
      const copy = openStorage(staged, { upgrade: true });
      try {
        copy.checkIntegrity(true);
        const actual = copy.loadDatabase();
        if (expected && (!snapshotsMatch(expected, actual) || !isDeepStrictEqual(sequences, copy.getSequences()))) {
          throw new DatabaseFileError('Restore verification failed: copied rows or ID sequences differ from the source.');
        }
        copy.sealForPublication();
        return Object.fromEntries(Object.entries(actual).map(([collection, rows]) => [collection, rows.length]));
      } finally {
        copy.close();
      }
    });
  } finally {
    original.close();
  }

  console.log(JSON.stringify({
    status: 'verified',
    operation: command,
    counts,
    ...(command === 'backup' ? { file: basename(target) } : {}),
  }));
}

async function main() {
  const args = process.argv.slice(2);
  const [command, source, output] = args;
  if (args.length !== 3 || (command !== 'backup' && command !== 'restore')) {
    console.error('Usage: node dist/sqlite-maintenance.cjs backup <source.sqlite> <backup-directory>\n' +
      '       node dist/sqlite-maintenance.cjs restore <backup.sqlite> <new.sqlite>');
    process.exitCode = 1;
    return;
  }

  try {
    await copyDatabase(command, source, output);
  } catch (error) {
    console.error(error instanceof DatabaseFileError ? error.message :
      'SQLite operation failed. Check the database integrity, file permissions and hard-link support.');
    process.exitCode = 1;
  }
}

void main();
