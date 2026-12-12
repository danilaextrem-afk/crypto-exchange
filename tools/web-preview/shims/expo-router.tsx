/**
 * Expo Router stand-in for the browser preview. The app's real layout files drive it
 * (app/_layout.tsx, app/(tabs)/_layout.tsx); screens are the app's real route files.
 * Only the subset of the API VeltriX uses is implemented.
 */
import { Children, cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ComponentType, ReactElement, ReactNode } from 'react';

export type RouteTable = Record<string, ComponentType>;

interface Entry {
  readonly key: number;
  /** '(tabs)' | '(auth)/welcome' | 'coin/[id]' | 'history' ... */
  readonly route: string;
  readonly params: Record<string, string>;
}

interface Nav {
  readonly stack: readonly Entry[];
  readonly tab: string;
  readonly tabParams: Record<string, string>;
  readonly routes: RouteTable;
  go(href: unknown, mode: 'push' | 'navigate' | 'replace'): void;
  back(): void;
}

const NavContext = createContext<Nav | null>(null);
const ParamsContext = createContext<Record<string, string>>({});
const TABS = new Set(['index', 'markets', 'trade', 'portfolio', 'profile', 'assets', 'services']);
const AUTH = new Set(['welcome', 'login', 'register']);
let nextKey = 1;

function parse(href: unknown): { pathname: string; params: Record<string, string> } | null {
  if (typeof href === 'string') {
    const [pathname = '/', search = ''] = href.split('?');
    return { pathname, params: Object.fromEntries(new URLSearchParams(search)) };
  }
  if (typeof href === 'object' && href !== null && typeof (href as { pathname?: unknown }).pathname === 'string') {
    const p = (href as { params?: Record<string, unknown> }).params ?? {};
    return { pathname: (href as { pathname: string }).pathname, params: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)])) };
  }
  return null;
}

type Target = { kind: 'tab'; tab: string; params: Record<string, string> } | { kind: 'route'; route: string; params: Record<string, string>; auth: boolean };

function resolve(href: unknown): Target | null {
  const parsed = parse(href);
  if (parsed === null) return null;
  const name = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  if (name === '') return { kind: 'tab', tab: 'index', params: parsed.params };
  if (TABS.has(name)) return { kind: 'tab', tab: name, params: parsed.params };
  if (AUTH.has(name)) return { kind: 'route', route: `(auth)/${name}`, params: parsed.params, auth: true };
  const dynamic = /^(coin|orderbook)\/(.+)$/.exec(name);
  if (dynamic && !dynamic[2]?.startsWith('[')) {
    const key = dynamic[1] === 'coin' ? 'id' : 'symbol';
    return { kind: 'route', route: `${dynamic[1]}/[${key}]`, params: { ...parsed.params, [key]: decodeURIComponent(dynamic[2] ?? '') }, auth: false };
  }
  return { kind: 'route', route: name, params: parsed.params, auth: false };
}

export function PreviewRouter({ routes, children, onNavigate }: { routes: RouteTable; children: ReactNode; onNavigate?: (path: string) => void }) {
  const [stack, setStack] = useState<Entry[]>([{ key: 0, route: '(tabs)', params: {} }]);
  const [tab, setTab] = useState('index');
  const [tabParams, setTabParams] = useState<Record<string, string>>({});

  const go = useCallback(
    (href: unknown, mode: 'push' | 'navigate' | 'replace') => {
      const target = resolve(href);
      if (target === null) return;
      if (target.kind === 'tab') {
        setTab(target.tab);
        setTabParams(target.params);
        setStack((s) => (s[0]?.route === '(tabs)' ? s.slice(0, 1) : [{ key: nextKey++, route: '(tabs)', params: {} }]));
        return;
      }
      if (!(target.route in routes)) {
        console.warn(`Unknown route: ${target.route}`);
        return;
      }
      const entry = { key: nextKey++, route: target.route, params: target.params };
      setStack((s) => {
        const top = s[s.length - 1];
        const switchingGroup = (top?.route.startsWith('(auth)') ?? false) !== target.auth;
        if (mode === 'replace' && switchingGroup) return [entry];
        if (mode === 'replace') return [...s.slice(0, -1), entry];
        return [...s, entry];
      });
    },
    [routes],
  );

  const back = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);
  const top = stack[stack.length - 1];
  useEffect(() => {
    if (!top || !onNavigate) return;
    if (top.route === '(tabs)') onNavigate(tab === 'index' ? '/' : `/${tab}`);
    else onNavigate(`/${top.route.replace('(auth)/', '').replace('[id]', top.params.id ?? '').replace('[symbol]', top.params.symbol ?? '')}`);
  }, [top, tab, onNavigate]);

  const value = useMemo<Nav>(() => ({ stack, tab, tabParams, routes, go, back }), [stack, tab, tabParams, routes, go, back]);
  return <NavContext.Provider value={value}>{children}</NavContext.Provider>;
}

function useNav(): Nav {
  const nav = useContext(NavContext);
  if (nav === null) throw new Error('PreviewRouter is missing');
  return nav;
}

export function useRouter() {
  const nav = useNav();
  return {
    push: (href: unknown) => nav.go(href, 'push'),
    navigate: (href: unknown) => nav.go(href, 'navigate'),
    replace: (href: unknown) => nav.go(href, 'replace'),
    back: () => nav.back(),
    canGoBack: () => nav.stack.length > 1,
    dismiss: () => nav.back(),
  };
}

/** The desktop sidebar uses Expo Router's single-child link. */
export function Link({ href, children }: { href: string; asChild: true; children: ReactElement<{ href?: string; onPress?: () => void }> }) {
  const { go } = useNav();
  return cloneElement(children, { href, onPress: () => go(href, 'navigate') });
}

export function useSegments(): string[] {
  const nav = useNav();
  const top = nav.stack[nav.stack.length - 1];
  if (!top) return [];
  if (top.route === '(tabs)') return ['(tabs)', nav.tab];
  return top.route.split('/');
}

/** The visible path, as Expo Router reports it: '/', '/markets', '/history', '/coin/bitcoin'… */
export function usePathname(): string {
  const nav = useNav();
  const top = nav.stack[nav.stack.length - 1];
  if (!top) return '/';
  if (top.route === '(tabs)') return nav.tab === 'index' ? '/' : `/${nav.tab}`;
  if (top.route.startsWith('(auth)/')) return `/${top.route.slice('(auth)/'.length)}`;
  return `/${top.route.replace(/\[(\w+)\]/g, (_, key: string) => top.params[key] ?? key)}`;
}

export function useLocalSearchParams<T>(): T {
  return useContext(ParamsContext) as unknown as T;
}

/** Only the top screen is mounted in the preview, so "focus" equals mount. */
export function useFocusEffect(effect: () => void | (() => void)): void {
  useEffect(() => effect(), [effect]);
}

function Screen() {
  return null;
}

/** Root stack: renders the top entry. Nested stacks (the (auth) group layout) are not needed here. */
function StackNavigator({ children }: { children?: ReactNode; screenOptions?: unknown }) {
  const nav = useNav();
  void children;
  const top = nav.stack[nav.stack.length - 1];
  if (!top) return null;
  const Component = nav.routes[top.route];
  if (!Component) return null;
  return (
    <ParamsContext.Provider value={top.params}>
      <div key={top.key} className="rn-v route" style={{ flex: '1 1 0%', minHeight: 0 }}>
        <Component />
      </div>
    </ParamsContext.Provider>
  );
}
export const Stack = Object.assign(StackNavigator, { Screen });

interface TabScreenProps {
  name: string;
  options?: { title?: string; href?: null; tabBarBadge?: number; tabBarIcon?: (p: { color: string; size: number; focused: boolean }) => ReactNode };
}

interface TabsOptions {
  tabBarActiveTintColor?: string;
  tabBarInactiveTintColor?: string;
  tabBarStyle?: { backgroundColor?: string; borderTopColor?: string };
  tabBarBadgeStyle?: { backgroundColor?: string; color?: string };
}

function TabsNavigator({ children, screenOptions }: { children?: ReactNode; screenOptions?: TabsOptions }) {
  const nav = useNav();
  const screens = Children.toArray(children)
    .filter((c): c is ReactElement<TabScreenProps> => isValidElement(c))
    .map((c) => c.props)
    .filter((screen) => screen.options?.href !== null);
  const Component = nav.routes[`(tabs)/${nav.tab}`];
  const active = screenOptions?.tabBarActiveTintColor ?? '#c6ff00';
  const inactive = screenOptions?.tabBarInactiveTintColor ?? '#7d8188';
  return (
    <div className="rn-v" style={{ flex: '1 1 0%', minHeight: 0 }}>
      <ParamsContext.Provider value={nav.tabParams}>
        <div key={`${nav.tab}:${JSON.stringify(nav.tabParams)}`} className="rn-v route" style={{ flex: '1 1 0%', minHeight: 0 }}>
          {Component ? <Component /> : null}
        </div>
      </ParamsContext.Provider>
      <nav className="tabbar" aria-label="Вкладки приложения" style={{ background: screenOptions?.tabBarStyle?.backgroundColor, borderTopColor: screenOptions?.tabBarStyle?.borderTopColor }}>
        {screens.map((s) => {
          const focused = s.name === nav.tab;
          const color = focused ? active : inactive;
          return (
            <button key={s.name} type="button" className="tab" aria-current={focused ? 'page' : undefined} style={{ color }} onClick={() => nav.go(s.name === 'index' ? '/' : `/${s.name}`, 'navigate')}>
              <span className="tab-icon">
                {s.options?.tabBarIcon?.({ color, size: 22, focused })}
                {s.options?.tabBarBadge ? (
                  <span className="tab-badge" style={{ background: screenOptions?.tabBarBadgeStyle?.backgroundColor, color: screenOptions?.tabBarBadgeStyle?.color }}>
                    {s.options.tabBarBadge}
                  </span>
                ) : null}
              </span>
              <span>{s.options?.title ?? s.name}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
export const Tabs = Object.assign(TabsNavigator, { Screen });
