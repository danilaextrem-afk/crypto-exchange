/**
 * Browser preview of the VeltriX mobile app: the project's real route files and screens, rendered
 * through a small React Native -> DOM layer (./shims). The app talks to a REAL VeltriX backend over
 * HTTP and WebSocket (address baked in at build time: VELTRIX_API_URL).
 */
import { useCallback, useEffect, useState } from 'react';
import { alerts, notifications } from './shims/bus.ts';
import type { AlertRequest } from './shims/bus.ts';
import { PreviewRouter } from './shims/expo-router.tsx';
import type { RouteTable } from './shims/expo-router.tsx';

import RootLayout from '../../mobile/app/_layout';
import TabsLayout from '../../mobile/app/(tabs)/_layout';
import HomeRoute from '../../mobile/app/(tabs)/index';
import MarketsRoute from '../../mobile/app/(tabs)/markets';
import TradeRoute from '../../mobile/app/(tabs)/trade';
import PortfolioRoute from '../../mobile/app/(tabs)/portfolio';
import ProfileRoute from '../../mobile/app/(tabs)/profile';
import WelcomeRoute from '../../mobile/app/(auth)/welcome';
import LoginRoute from '../../mobile/app/(auth)/login';
import RegisterRoute from '../../mobile/app/(auth)/register';
import CoinRoute from '../../mobile/app/coin/[id]';
import OrderBookRoute from '../../mobile/app/orderbook/[symbol]';
import HistoryRoute from '../../mobile/app/history';
import AnalyticsRoute from '../../mobile/app/analytics';
import JournalRoute from '../../mobile/app/journal';
import AssetsRoute from '../../mobile/app/(tabs)/assets';
import ServicesRoute from '../../mobile/app/(tabs)/services';
import AdminRoute from '../../mobile/app/admin';
import FavoritesRoute from '../../mobile/app/favorites';
import ConverterRoute from '../../mobile/app/converter';
import PriceAlertsRoute from '../../mobile/app/price-alerts';
import NotificationsRoute from '../../mobile/app/notifications';
import SettingsRoute from '../../mobile/app/settings';
import AssistantRoute from '../../mobile/app/assistant';
import CompareRoute from '../../mobile/app/compare';
import SupportRoute from '../../mobile/app/support';
import AboutRoute from '../../mobile/app/about';
import CommunityRoute from '../../mobile/app/community';
import EducationRoute from '../../mobile/app/education';
import FuturesRoute from '../../mobile/app/futures';

const ReactDOM = (globalThis as unknown as { ReactDOM: { createRoot(el: Element): { render(node: unknown): void } } }).ReactDOM;

const ROUTES: RouteTable = {
  '(tabs)': TabsLayout,
  '(tabs)/index': HomeRoute,
  '(tabs)/markets': MarketsRoute,
  '(tabs)/trade': TradeRoute,
  '(tabs)/portfolio': PortfolioRoute,
  '(tabs)/profile': ProfileRoute,
  '(auth)/welcome': WelcomeRoute,
  '(auth)/login': LoginRoute,
  '(auth)/register': RegisterRoute,
  'coin/[id]': CoinRoute,
  'orderbook/[symbol]': OrderBookRoute,
  history: HistoryRoute,
  '(tabs)/assets': AssetsRoute,
  '(tabs)/services': ServicesRoute,
  analytics: AnalyticsRoute,
  journal: JournalRoute,
  admin: AdminRoute,
  favorites: FavoritesRoute,
  converter: ConverterRoute,
  'price-alerts': PriceAlertsRoute,
  notifications: NotificationsRoute,
  settings: SettingsRoute,
  assistant: AssistantRoute,
  compare: CompareRoute,
  support: SupportRoute,
  about: AboutRoute,
  community: CommunityRoute,
  education: EducationRoute,
  futures: FuturesRoute,
};

function NotificationBanner() {
  const [current, setCurrent] = useState<{ title: string; body: string; key: number } | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = notifications.on((n) => {
      setCurrent({ ...n, key: Date.now() });
      clearTimeout(timer);
      timer = setTimeout(() => setCurrent(null), 5000);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, []);
  if (current === null) return null;
  return (
    <div key={current.key} className="notice" role="status" onClick={() => setCurrent(null)}>
      <strong>{current.title}</strong>
      <span>{current.body}</span>
    </div>
  );
}

function AlertHost() {
  const [queue, setQueue] = useState<AlertRequest[]>([]);
  useEffect(() => alerts.on((a) => setQueue((q) => [...q, a])), []);
  const current = queue[0];
  if (!current) return null;
  const close = () => setQueue((q) => q.slice(1));
  return (
    <div className="alert-backdrop">
      <div className="alert" role="alertdialog" aria-label={current.title}>
        <strong>{current.title}</strong>
        {current.message ? <p>{current.message}</p> : null}
        <div className="alert-buttons">
          {current.buttons.map((b, i) => (
            <button
              key={`${b.text}-${i}`}
              type="button"
              className={b.style === 'destructive' ? 'destructive' : b.style === 'cancel' ? 'cancel' : ''}
              onClick={() => {
                close();
                b.onPress?.();
              }}
            >
              {b.text ?? 'OK'}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function Phone() {
  const [path, setPath] = useState('/');
  const onNavigate = useCallback((p: string) => setPath(p), []);
  return (
    <div className="device">
      <div className="phone" aria-label="Приложение VeltriX">
        <div className="screen">
          <PreviewRouter routes={ROUTES} onNavigate={onNavigate}>
            <RootLayout />
          </PreviewRouter>
        </div>
        <div id="phone-overlay" className="overlay">
          <NotificationBanner />
          <AlertHost />
        </div>
      </div>
      <p className="route-label">
        Маршрут: <code id="route">{path}</code>
      </p>
    </div>
  );
}

const root = document.getElementById('root');
if (root) ReactDOM.createRoot(root).render(<Phone />);
