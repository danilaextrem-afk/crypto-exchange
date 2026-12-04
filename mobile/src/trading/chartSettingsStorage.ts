import AsyncStorage from '@react-native-async-storage/async-storage';

import type { ChartSettings } from './chartSettings';
import { CHART_SETTINGS_KEY, defaultSettings, parseSettings, serializeSettings } from './chartSettings';

/** Same wrapper pattern as the portfolio: unreadable data is kept under a backup key, never thrown. */
const CORRUPT_KEY = `${CHART_SETTINGS_KEY}.corrupt`;

export async function loadChartSettings(): Promise<ChartSettings> {
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(CHART_SETTINGS_KEY);
  } catch {
    return defaultSettings();
  }
  const { settings, recovered } = parseSettings(raw);
  if (recovered && raw !== null) {
    try {
      await AsyncStorage.setItem(CORRUPT_KEY, raw);
    } catch {
      // the backup is optional
    }
  }
  return settings;
}

export async function saveChartSettings(settings: ChartSettings): Promise<void> {
  try {
    await AsyncStorage.setItem(CHART_SETTINGS_KEY, serializeSettings(settings));
  } catch {
    // a full or unavailable storage must not break trading: settings just are not remembered
  }
}
