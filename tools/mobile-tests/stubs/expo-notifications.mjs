// expo-notifications stub with the __state contract used by priceAlerts.logic.test.ts:
// __state.granted controls permission, __state.scheduled collects requests, __state.fail makes scheduling throw.
export const __state = { granted: false, scheduled: [], fail: false };
export const PermissionStatus = { GRANTED: 'granted', DENIED: 'denied', UNDETERMINED: 'undetermined' };
export const AndroidImportance = { MAX: 5, HIGH: 4, DEFAULT: 3, LOW: 2, MIN: 1 };
const permission = () => ({ status: __state.granted ? 'granted' : 'denied', granted: __state.granted, canAskAgain: true, expires: 'never' });
export function setNotificationHandler() {}
export async function setNotificationChannelAsync() { return null; }
export async function getPermissionsAsync() { return permission(); }
export async function requestPermissionsAsync() { return permission(); }
export async function scheduleNotificationAsync(request) {
  if (__state.fail) throw new Error('scheduling failed (test)');
  __state.scheduled.push(request);
  return `n-${__state.scheduled.length}`;
}
export function addNotificationResponseReceivedListener() { return { remove() {} }; }
