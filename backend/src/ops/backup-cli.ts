/**
 * Backup command for operators:
 *   node dist/ops/backup-cli.js [--out DIR] [--keep N] [--checksum]      make a verified backup of DATABASE_PATH
 *   node dist/ops/backup-cli.js --verify FILE [--require-spot]  check an existing backup
 * DATABASE_PATH comes from the environment, as for the server. Prints one JSON line; exit 1 on failure.
 */
import { backupDatabase, verifyBackup } from './backup.ts';

const args = process.argv.slice(2);
const value = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

try {
  const requireSpot = args.includes('--require-spot');
  const verify = value('--verify');
  const includeSha256 = args.includes('--checksum');
  if (args.includes('--verify') && (!verify || verify.startsWith('--'))) throw new Error('--verify needs a backup file');
  if (requireSpot && verify === undefined) throw new Error('--require-spot needs --verify FILE');
  if (verify !== undefined) {
    if (includeSha256) throw new Error('--checksum is for creating a backup, not --verify');
    const report = verifyBackup(verify, { requireSpot });
    process.stdout.write(`${JSON.stringify({ ok: true, file: verify, ...report, ...(requireSpot ? { spotSchema: 'ok' } : {}) })}\n`);
  } else {
    const databasePath = process.env.DATABASE_PATH ?? './data/veltrix.db';
    const out = value('--out') ?? process.env.BACKUP_DIR ?? './data/backups';
    const keep = Number(value('--keep') ?? process.env.BACKUP_KEEP ?? '14');
    const report = await backupDatabase(databasePath, out, keep, new Date(), { includeSha256 });
    process.stdout.write(`${JSON.stringify({ ok: true, ...report })}\n`);
  }
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
  process.exit(1);
}
