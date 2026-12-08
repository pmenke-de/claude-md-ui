import { loadSetting, saveSetting } from '../lib/storage.ts';
import { Store } from './store.ts';

/** Opt-in for browser notifications about Claude replies while the tab is in the background. */
export const notifyStore = new Store<boolean>(loadSetting('threads.notify', false));

export function notificationsSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function notificationsEnabled(): boolean {
  return notifyStore.get() && notificationsSupported() && Notification.permission === 'granted';
}

/** Turns notifications on (asking for permission) or off; returns the resulting state. */
export async function setNotifications(enabled: boolean): Promise<boolean> {
  if (enabled && notificationsSupported() && Notification.permission !== 'granted') {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') enabled = false;
  }
  saveSetting('threads.notify', enabled);
  notifyStore.set(enabled);
  return enabled;
}
