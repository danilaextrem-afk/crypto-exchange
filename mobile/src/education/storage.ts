import AsyncStorage from '@react-native-async-storage/async-storage';

import { EMPTY_PROGRESS, type EducationProgress, type QuizRecord } from './progress';

/** Versioned key: bump the version and add a migration when the format changes. */
export const EDUCATION_STORAGE_KEY = 'veltrix.education.v1';
const CORRUPT_BACKUP_KEY = `${EDUCATION_STORAGE_KEY}.corrupt`;

function isQuizRecord(v: unknown): v is QuizRecord {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return typeof r.correct === 'number' && Number.isFinite(r.correct) && typeof r.total === 'number' && Number.isFinite(r.total) && typeof r.passed === 'boolean';
}

/** Returns a valid progress object or null if the shape is wrong. Unknown entries are dropped. */
export function parseProgress(raw: string): EducationProgress | null {
  try {
    const p: unknown = JSON.parse(raw);
    if (typeof p !== 'object' || p === null || (p as { version?: unknown }).version !== 1) return null;
    const { read, quiz } = p as { read?: unknown; quiz?: unknown };
    if (typeof read !== 'object' || read === null || typeof quiz !== 'object' || quiz === null) return null;
    const cleanRead: Record<string, true> = {};
    for (const [k, v] of Object.entries(read)) if (v === true) cleanRead[k] = true;
    const cleanQuiz: Record<string, QuizRecord> = {};
    for (const [k, v] of Object.entries(quiz)) if (isQuizRecord(v)) cleanQuiz[k] = v;
    return { version: 1, read: cleanRead, quiz: cleanQuiz };
  } catch {
    return null;
  }
}

/** Loads progress; broken data is kept under a backup key and progress starts empty. */
export async function loadProgress(): Promise<EducationProgress> {
  const raw = await AsyncStorage.getItem(EDUCATION_STORAGE_KEY);
  if (raw === null) return EMPTY_PROGRESS;
  const parsed = parseProgress(raw);
  if (parsed !== null) return parsed;
  try {
    await AsyncStorage.setItem(CORRUPT_BACKUP_KEY, raw);
  } catch {
    // the backup is optional
  }
  return EMPTY_PROGRESS;
}

export async function saveProgress(progress: EducationProgress): Promise<void> {
  await AsyncStorage.setItem(EDUCATION_STORAGE_KEY, JSON.stringify(progress));
}

export async function clearProgress(): Promise<void> {
  await AsyncStorage.removeItem(EDUCATION_STORAGE_KEY);
}
