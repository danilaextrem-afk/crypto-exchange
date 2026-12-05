import type { LiveConfig } from '../config/config.ts';
import type { Database } from '../db/database.ts';

/** Records the last authenticated policy per venue environment, including withdrawals of approval. */
export function acceptLiveReleaseSequence(db: Database, environment: LiveConfig['venueEnv'], sequence: number, digest: string): boolean {
  const read = () => db.get<{ sequence: number; digest: string }>('SELECT sequence, digest FROM live_release_sequences WHERE venue_env = ?', environment);
  const previous = read();
  if (previous?.sequence === sequence && previous.digest === digest) return true;

  return db.transaction(() => {
    const current = read();
    if (current !== undefined && sequence <= current.sequence) {
      return sequence === current.sequence && digest === current.digest;
    }
    db.run(`INSERT INTO live_release_sequences (venue_env, sequence, digest) VALUES (?, ?, ?)
      ON CONFLICT(venue_env) DO UPDATE SET sequence = excluded.sequence, digest = excluded.digest`, environment, sequence, digest);
    return true;
  });
}
