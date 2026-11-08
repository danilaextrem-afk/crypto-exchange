import { useRouter } from 'expo-router';

import { Screen } from '../../src/components';
import { DashboardScreen } from '../../src/dashboard';
import { useNotificationsBadge } from '../../src/notifications/NotificationsProvider';
import { useFavorites } from '../../src/providers/FavoritesProvider';
import { DemoSummaryCard } from '../../src/trading/DemoSummaryCard';
import { IconButton } from '../../src/ui/kit';

/** «Главная»: demo account summary + the stage 12 market dashboard. */
export default function HomeRoute() {
  const router = useRouter();
  const { favoriteIds } = useFavorites();
  const { unreadCount } = useNotificationsBadge();
  return (
    <Screen>
      <DashboardScreen
        topInset={0}
        favoriteIds={favoriteIds}
        header={<DemoSummaryCard onPress={() => router.navigate('/portfolio')} />}
        titleRight={<IconButton icon="notifications-none" label="Уведомления" badge={unreadCount} onPress={() => router.push('/notifications')} />}
        onOpenCoin={(id) => router.push({ pathname: '/coin/[id]', params: { id } })}
        onOpenMarket={() => router.navigate('/markets')}
        onOpenTrade={() => router.navigate('/trade')}
        onOpenFavorites={() => router.push('/favorites')}
        onOpenConverter={() => router.push('/converter')}
        onOpenAlerts={() => router.push('/price-alerts')}
        onOpenCompare={() => router.push('/compare')}
      />
    </Screen>
  );
}
