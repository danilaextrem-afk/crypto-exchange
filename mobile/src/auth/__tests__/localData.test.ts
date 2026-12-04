import AsyncStorage from '@react-native-async-storage/async-storage';

import { EDUCATION_STORAGE_KEY } from '../../education/storage';
import { PORTFOLIO_STORAGE_KEY } from '../../portfolio/storage';
import { PRICE_ALERTS_STORAGE_KEY } from '../../priceAlerts/services/priceAlertStorage';
import { CHART_SETTINGS_KEY } from '../../trading/chartSettings';
import { LOCAL_DATA_OWNER_KEY, claimLocalData, forgetLocalData, wipeLocalData } from '../localData';

const SESSION_KEY = 'veltrix.session.v1';
const LANGUAGE_KEY = 'veltrix.ai.language.v1';
const AI_KEY = 'veltrix.ai.lastConversation.support';

async function seed(): Promise<void> {
  await AsyncStorage.clear();
  await AsyncStorage.setItem(EDUCATION_STORAGE_KEY, '{"version":1}');
  await AsyncStorage.setItem(`${EDUCATION_STORAGE_KEY}.corrupt`, '{broken');
  await AsyncStorage.setItem(PORTFOLIO_STORAGE_KEY, '{"version":1,"holdings":[]}');
  await AsyncStorage.setItem(PRICE_ALERTS_STORAGE_KEY, '{"version":1,"alerts":[]}');
  await AsyncStorage.setItem(CHART_SETTINGS_KEY, '{"version":1}');
  await AsyncStorage.setItem(AI_KEY, 'conv-1');
  await AsyncStorage.setItem(SESSION_KEY, 'token');
  await AsyncStorage.setItem(LANGUAGE_KEY, 'ru');
}

const present = async (key: string): Promise<boolean> => (await AsyncStorage.getItem(key)) !== null;

describe('local data ownership', () => {
  it('the first account adopts data without an owner mark and keeps it', async () => {
    await seed();
    await claimLocalData('usr_a');
    expect(await AsyncStorage.getItem(LOCAL_DATA_OWNER_KEY)).toBe('usr_a');
    expect(await present(PORTFOLIO_STORAGE_KEY)).toBe(true);
    expect(await present(EDUCATION_STORAGE_KEY)).toBe(true);
  });

  it('the same account signing in again keeps its data', async () => {
    await seed();
    await claimLocalData('usr_a');
    await claimLocalData('usr_a');
    expect(await present(PORTFOLIO_STORAGE_KEY)).toBe(true);
    expect(await present(PRICE_ALERTS_STORAGE_KEY)).toBe(true);
    expect(await present(AI_KEY)).toBe(true);
  });

  it('another account signing in does not inherit the previous owner\'s data', async () => {
    await seed();
    await claimLocalData('usr_a');
    await claimLocalData('usr_b');
    for (const key of [EDUCATION_STORAGE_KEY, `${EDUCATION_STORAGE_KEY}.corrupt`, PORTFOLIO_STORAGE_KEY, PRICE_ALERTS_STORAGE_KEY, CHART_SETTINGS_KEY, AI_KEY]) {
      expect(await present(key)).toBe(false);
    }
    expect(await AsyncStorage.getItem(LOCAL_DATA_OWNER_KEY)).toBe('usr_b');
  });

  it('never touches the session token or device-wide preferences', async () => {
    await seed();
    await claimLocalData('usr_a');
    await claimLocalData('usr_b');
    await wipeLocalData();
    expect(await AsyncStorage.getItem(SESSION_KEY)).toBe('token');
    expect(await AsyncStorage.getItem(LANGUAGE_KEY)).toBe('ru');
  });

  it('deleting the account removes its data and the owner mark', async () => {
    await seed();
    await claimLocalData('usr_a');
    await forgetLocalData();
    expect(await present(PORTFOLIO_STORAGE_KEY)).toBe(false);
    expect(await present(EDUCATION_STORAGE_KEY)).toBe(false);
    expect(await present(AI_KEY)).toBe(false);
    expect(await present(LOCAL_DATA_OWNER_KEY)).toBe(false);
  });
});
