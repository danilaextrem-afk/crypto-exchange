import { useRouter } from 'expo-router';

import { Screen } from '../../src/components';
import { DashboardScreen } from '../../src/dashboard';
import { useNotificationsBadge } from '../../src/notifications/NotificationsProvider';
import { useFavorites } from '../../src/providers/FavoritesProvider';
import { DemoSummaryCard } from '../../src/trading/DemoSummaryCard';
import { HomeHero } from '../../src/dashboard/HomeHero';
import { colors } from '../../src/theme';
import { IconButton } from '../../src/ui/kit';
import { useLayout } from '../../src/ui/layout';

/** «Главная»: demo account summary + the stage 12 market dashboard. */
export default function HomeRoute() {
  const router = useRouter();
  const { favoriteIds } = useFavorites();
  const { unreadCount } = useNotificationsBadge();
  const { desktop } = useLayout();
  return (
    <Screen tint={desktop ? undefined : colors.sheet}>
      <DashboardScreen
        phoneHero={
          <HomeHero
            onOpenPortfolio={() => router.navigate('/portfolio')}
            onOpenProfile={() => router.navigate('/profile')}
            onOpenSupport={() => router.push('/support')}
            onOpenNotifications={() => router.push('/notifications')}
            unread={unreadCount}
            actions={[
              { key: 'trade', label: 'Торговля', icon: 'candlestick-chart', onPress: () => router.navigate('/trade') },
              { key: 'favorites', label: 'Избранное', icon: 'star-border', onPress: () => router.push('/favorites') },
              { key: 'wallet', label: 'Активы', icon: 'account-balance-wallet', onPress: () => router.push('/assets') },
              { key: 'converter', label: 'Конвертер', icon: 'sync', onPress: () => router.push('/converter') },
              { key: 'alerts', label: 'Оповещения', icon: 'notifications-active', onPress: () => router.push('/price-alerts') },
            ]}
          />
        }
        topInset={0}
        favoriteIds={favoriteIds}
        header={<DemoSummaryCard onPress={() => router.navigate('/portfolio')} />}
        titleRight={<IconButton icon="notifications-none" label="Уведомления" badge={unreadCount} onPress={() => router.push('/notifications')} />}
        onOpenCoin={(id) => router.push({ pathname: '/coin/[id]', params: { id } })}
        onOpenMarket={() => router.navigate('/markets')}
        onOpenTrade={(symbol) => router.push({ pathname: '/trade', params: { symbol, mode: 'demo' } })}
        onOpenFavorites={() => router.push('/favorites')}
        onOpenConverter={() => router.push('/converter')}
        onOpenAlerts={() => router.push('/price-alerts')}
        onOpenCompare={() => router.push('/compare')}
      />
    </Screen>
  );
}
