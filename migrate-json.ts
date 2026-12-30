import { readFileSync, realpathSync, statSync } from 'node:fs';
import { DatabaseFileError, publishDatabase, snapshotsMatch } from './database-files';
import { openStorage } from './storage';
import { parseSnapshotJson, SnapshotError, validateSnapshot } from './snapshot';

async function migrate(sourceArg: string, targetArg: string) {
  const source = realpathSync(sourceArg);
  if (!statSync(source).isFile()) throw new SnapshotError('Source must be a regular JSON file.');
  const bytes = readFileSync(source);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new SnapshotError('JSON source must be valid UTF-8.');
  }
  const expected = validateSnapshot(parseSnapshotJson(text), true);

  await publishDatabase(source, targetArg, staged => {
    const storage = openStorage(staged);
    try {
      storage.transaction(() => storage.replaceSnapshot(expected));
      if (!snapshotsMatch(storage.loadDatabase(), expected)) {
        throw new SnapshotError('Verification failed: SQLite rows differ from the validated source.');
      }
      storage.checkIntegrity(true);
      storage.sealForPublication();
    } finally {
      storage.close();
    }
  });

  const knownUserIds = new Set(expected.users.map(user => user.id));
  const historicalReferences = [...expected.requests, ...expected.archived_requests]
    .flatMap(request => [request.assignee_id, request.requester_id])
    .filter(id => id != null && !knownUserIds.has(id)).length;
  const counts = Object.fromEntries(Object.entries(expected).map(([name, rows]) => [name, rows.length]));
  console.log(JSON.stringify({ status: 'verified', counts, historicalUserReferences: historicalReferences }));
}

async function main() {
  const args = process.argv.slice(2);
  try {
    if (args.length !== 2) throw new SnapshotError('Usage: node dist/migrate-json.cjs <source.json> <new.sqlite>');
    await migrate(args[0], args[1]);
  } catch (error) {
    console.error(error instanceof SnapshotError || error instanceof DatabaseFileError ? error.message :
      'Migration failed while reading the source, staging SQLite, or publishing the new file. Check file access and hard-link support.');
    process.exitCode = 1;
  }
}

void main();
