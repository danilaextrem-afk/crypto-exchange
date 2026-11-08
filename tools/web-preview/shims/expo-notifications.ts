import { notifications } from './bus';
/** Browser stand-in for expo-notifications: permission is granted, notifications appear on the phone frame. */
export const AndroidImportance = { MAX: 5, HIGH: 4, DEFAULT: 3, LOW: 2, MIN: 1 };
export const PermissionStatus = { GRANTED: 'granted', DENIED: 'denied', UNDETERMINED: 'undetermined' } as const;
const granted = { status: 'granted', granted: true, canAskAgain: true, expires: 'never' };
export function setNotificationHandler(): void {}
export async function setNotificationChannelAsync(): Promise<null> { return null; }
export async function getPermissionsAsync() { return granted; }
export async function requestPermissionsAsync() { return granted; }
export async function scheduleNotificationAsync(request: { content?: { title?: string; body?: string } }): Promise<string> {
  notifications.emit({ title: request.content?.title ?? 'VeltriX', body: request.content?.body ?? '' });
  return crypto.randomUUID();
}
export function addNotificationResponseReceivedListener() { return { remove() {} }; }
