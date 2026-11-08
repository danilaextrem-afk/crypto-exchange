/** Tiny event bus between the app shims (alerts, notifications) and the preview frame. */
type Listener<T> = (value: T) => void;
export function channel<T>() {
  const listeners = new Set<Listener<T>>();
  return {
    emit(value: T) { for (const l of [...listeners]) l(value); },
    on(l: Listener<T>) { listeners.add(l); return () => { listeners.delete(l); }; },
  };
}
export interface AlertButton { text?: string; style?: 'default' | 'cancel' | 'destructive'; onPress?: () => void }
export interface AlertRequest { title: string; message?: string; buttons: AlertButton[] }
export const alerts = channel<AlertRequest>();
export interface NotificationEvent { title: string; body: string }
export const notifications = channel<NotificationEvent>();
