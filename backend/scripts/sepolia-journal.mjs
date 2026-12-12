// Independent testnet evidence only. No imports from the application or exchange ledger.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { observeUsdc } from './sepolia-usdc.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
const address = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value);
const positive = value => typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < 2n ** 256n;
const key = ({ tx, ordinal }) => 'sepolia:USDC:' + tx + ':' + ordinal;

function check(ok) {
  if (!ok) throw new Error('Invalid Sepolia journal or input');
}

function manifest(file, pin) {
  check(isAbsolute(file) && lstatSync(file).isFile() && lstatSync(file).size <= 128 * 1024);
  const bytes = readFileSync(file);
  check(sha(bytes) === pin);
  const entries = JSON.parse(bytes.toString('utf8'));
  check(Array.isArray(entries) && entries.length > 0 && entries.length <= 100);
  const events = new Set(), references = new Set();
  for (const row of entries) {
    check(row && Object.keys(row).sort().join() === 'amountMicros,ordinal,recipient,reference,tx' &&
      typeof row.reference === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(row.reference) &&
      hash(row.tx) && Number.isSafeInteger(row.ordinal) && row.ordinal >= 0 &&
      address(row.recipient) && BigInt(row.recipient) > 0n && positive(row.amountMicros) &&
      !events.has(key(row)) && !references.has(row.reference));
    events.add(key(row));
    references.add(row.reference);
  }
  return entries;
}

const schema = [
  'CREATE TABLE history (seq INTEGER PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL UNIQUE) STRICT',
  "CREATE TRIGGER immutable_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT,'Immutable history'); END",
  "CREATE TRIGGER immutable_delete BEFORE DELETE ON history BEGIN SELECT RAISE(ABORT,'Immutable history'); END",
  "CREATE TRIGGER next_entry BEFORE INSERT ON history WHEN NEW.seq <> (SELECT COALESCE(MAX(seq),0)+1 FROM history) BEGIN SELECT RAISE(ABORT,'Invalid sequence'); END",
];

function connect(path, init, readOnly) {
  check(isAbsolute(path));
  if (init) closeSync(openSync(path, 'wx', 0o600));
  const file = lstatSync(path);
  check(file.isFile() && file.nlink === 1);
  const db = new DatabaseSync(path, { readOnly, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000');
    if (init) db.exec('BEGIN IMMEDIATE;' + schema.join(';') + ';COMMIT');
    const actual = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY rowid").all();
    check(actual.length === schema.length && actual.every((row, i) => row.sql === schema[i]));
    check(db.prepare('PRAGMA quick_check').get().quick_check === 'ok');
    if (!readOnly) db.exec('PRAGMA synchronous=FULL');
    return db;
  } catch (error) { db.close(); throw error; }
}

// Recompute every decision from immutable observations. Rechecks produce a new
// snapshot, never incremental credits. A prior conflict cannot clear itself.
function reconcile(entries, observations, history) {
  check(Array.isArray(observations) && observations.length === entries.length);
  const fees = new Map(), txBlocks = new Map();
  let amount = 0n, pending = 0, unavailable = 0;
  for (const [i, expected] of entries.entries()) {
    const row = observations[i];
    if (row === null) { unavailable++; continue; }
    check(row.eventId === key(expected) && hash(row.blockHash) && positive(row.height) &&
      address(row.sender) && address(row.recipient) && positive(row.amountMicros) &&
      positive(row.transactionFeeWei) && positive(row.confirmations) &&
      ['FINALIZED', 'PENDING'].includes(row.state));
    const identity = JSON.stringify([row.sender, row.recipient, row.amountMicros]);
    const earlier = history.events.get(row.eventId);
    if (expected.amountMicros !== row.amountMicros || expected.recipient !== row.recipient ||
        (earlier && (earlier.identity !== identity || (earlier.final && row.state !== 'FINALIZED')))) {
      history.review = true;
    }
    history.events.set(row.eventId, { identity, final: row.state === 'FINALIZED' });
    // Bind all logs from a transaction to the same inclusion and charge its fee once.
    const inclusion = JSON.stringify([row.blockHash, row.height, row.transactionFeeWei]);
    const prior = history.transactions.get(expected.tx);
    if (prior && prior !== inclusion) history.review = true;
    history.transactions.set(expected.tx, inclusion);
    if (txBlocks.has(expected.tx) && txBlocks.get(expected.tx) !== row.state) unavailable++;
    txBlocks.set(expected.tx, row.state);
    fees.set(expected.tx, BigInt(row.transactionFeeWei));
    if (row.state === 'PENDING') pending++;
    amount += BigInt(row.amountMicros);
  }
  const state = history.review ? 'REVIEW' : unavailable ? 'UNVERIFIED' : pending ? 'PENDING' : 'MATCHED';
  return state === 'MATCHED' ? { state, events: entries.length, transactions: fees.size,
    amountMicros: amount.toString(), transactionFeesWei: [...fees.values()].reduce((a, b) => a + b, 0n).toString() } : { state };
}

function digest(previous, seq, body) {
  return sha(JSON.stringify(['VeltriX/sepolia-journal/v1', previous, seq, body]));
}

function replay(db, pin, entries, checkpoint) {
  const history = { events: new Map(), transactions: new Map(), review: false };
  let anchored = false, head = pin, seq = 0, result = { state: 'EMPTY' };
  for (const row of db.prepare('SELECT seq, body, digest FROM history ORDER BY seq').iterate()) {
    check(row.seq === ++seq && row.digest === digest(head, seq, row.body));
    const item = JSON.parse(row.body);
    check(Number.isSafeInteger(item.time) && item.time >= 0);
    if (seq === 1) check(item.kind === 'INIT' && item.pin === pin && typeof item.journalId === 'string');
    else if (item.kind === 'START') result = { state: 'INCOMPLETE' };
    else {
      check(item.kind === 'FINISH' && result.state === 'INCOMPLETE');
      result = reconcile(entries, item.observations, history);
    }
    head = row.digest;
    if (head === checkpoint) anchored = true;
  }
  check(seq > 0 && anchored);
  return { seq, head, result, history };
}

function append(db, previous, item) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const latest = db.prepare('SELECT seq, digest FROM history ORDER BY seq DESC LIMIT 1').get();
    // A newer attempt owns the snapshot. Never let a slow RPC response replace it.
    check(previous.seq === 0 ? !latest : latest?.seq === previous.seq && latest.digest === previous.head);
    const seq = previous.seq + 1;
    const body = JSON.stringify({ ...item, time: Date.now() });
    const head = digest(previous.head, seq, body);
    db.prepare('INSERT INTO history VALUES (?, ?, ?)').run(seq, body, head);
    db.exec('COMMIT');
    return { seq, head };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export async function inspectJournal(mode, path, list, pin, checkpoint) {
  check(['init', 'refresh', 'verify', 'inspect'].includes(mode));
  const entries = manifest(list, pin);
  check(mode === 'init' ? checkpoint === undefined : typeof checkpoint === 'string' && /^[0-9a-f]{64}$/.test(checkpoint));
  const db = connect(path, mode === 'init', mode === 'verify' || mode === 'inspect');
  try {
    if (mode === 'init') {
      return { state: 'EMPTY', ...append(db, { seq: 0, head: pin }, { kind: 'INIT', pin, journalId: randomUUID() }) };
    }
    const last = replay(db, pin, entries, checkpoint);
    // Inspect only proves descent from a known pin. Never accept an unpinned
    // suffix as a verified financial result or advance the trust anchor here.
    if (mode === 'inspect') return { state: 'REVIEW_SUFFIX', incomplete: last.result.state === 'INCOMPLETE',
      seq: last.seq, candidateHead: last.head };
    check(last.head === checkpoint);
    if (mode === 'verify') return { ...last.result, seq: last.seq, head: last.head };
    const started = append(db, last, { kind: 'START' });
    const observations = [];
    for (const { tx, ordinal } of entries) {
      try { observations.push(await observeUsdc(tx, ordinal)); }
      catch { observations.push(null); }
    }
    const result = reconcile(entries, observations, last.history);
    return { ...result, ...append(db, started, { kind: 'FINISH', observations }) };
  } finally { db.close(); }
}

if (import.meta.main) {
  try {
    const [mode, path, list, pin, checkpoint] = process.argv.slice(2);
    check(process.argv.length === (mode === 'init' ? 6 : 7));
    const result = await inspectJournal(mode, path, list, pin, checkpoint);
    console.log(JSON.stringify(result));
    if (mode !== 'init' && result.state !== 'MATCHED') process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ state: 'INVALID_OR_STALE' }));
    process.exitCode = 2;
  }
}
