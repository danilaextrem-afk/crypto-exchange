import AsyncStorage from '@react-native-async-storage/async-storage';

import { EDUCATION_STORAGE_KEY } from '../education/storage';
import { PORTFOLIO_STORAGE_KEY } from '../portfolio/storage';
import { PRICE_ALERTS_STORAGE_KEY } from '../priceAlerts/services/priceAlertStorage';
import { CHART_SETTINGS_KEY } from '../trading/chartSettings';

/**
 * Data the app keeps on the device for one account (learning progress, local portfolio, price alerts,
 * chart settings and drawings, the last AI dialog id). The keys are not scoped per account, so the
 * device remembers WHOSE data they hold:
 *
 *   - another account signs in on this device → the previous owner's data is removed first;
 *   - the same account signs in again → its data stays (a plain sign-out does not erase it);
 *   - the account is deleted → its data is removed and the owner mark with it.
 *
 * Data found without an owner mark (written before this mark existed) is adopted by the first account
 * that signs in: erasing it for everybody would destroy the data of the usual single-user device.
 */
export const LOCAL_DATA_OWNER_KEY = 'veltrix.localData.owner.v1';
const AI_LAST_DIALOG_PREFIX = 'veltrix.ai.lastConversation.';
const ACCOUNT_KEYS: readonly string[] = [EDUCATION_STORAGE_KEY, PORTFOLIO_STORAGE_KEY, PRICE_ALERTS_STORAGE_KEY, CHART_SETTINGS_KEY].flatMap((key) => [key, `${key}.corrupt`]);

/** Removes every per-account value from the device (not the session token, not device-wide preferences). */
export async function wipeLocalData(): Promise<void> {
  for (const key of ACCOUNT_KEYS) await AsyncStorage.removeItem(key);
  const all = await AsyncStorage.getAllKeys();
  for (const key of all) if (key.startsWith(AI_LAST_DIALOG_PREFIX)) await AsyncStorage.removeItem(key);
}

/** Call after a successful sign-in: erases the data of a different previous owner, then records this account as the owner. */
export async function claimLocalData(userId: string): Promise<void> {
  const owner = await AsyncStorage.getItem(LOCAL_DATA_OWNER_KEY);
  if (owner === userId) return;
  if (owner !== null) await wipeLocalData(); // throws before the mark changes: the next sign-in tries again
  await AsyncStorage.setItem(LOCAL_DATA_OWNER_KEY, userId);
}

/** Call after the account was deleted on the server. */
export async function forgetLocalData(): Promise<void> {
  await wipeLocalData();
  await AsyncStorage.removeItem(LOCAL_DATA_OWNER_KEY);
}
