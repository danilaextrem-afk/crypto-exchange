import { useRouter } from 'expo-router';

import { ProfileScreen } from '../../src/account/AccountScreens';
import { Screen } from '../../src/components';

export default function ProfileRoute() {
  const router = useRouter();
  return (
    <Screen>
      <ProfileScreen
        nav={{
          openSettings: () => router.push('/settings'),
          openNotifications: () => router.push('/notifications'),
          openAssistant: () => router.push('/assistant'),
          openSupport: () => router.push('/support'),
          openHistory: () => router.push('/history'),
          openAnalytics: () => router.push('/analytics'),
          openJournal: () => router.push('/journal'),
          openFutures: () => router.push('/futures'),
          openAlerts: () => router.push('/price-alerts'),
          openAdmin: () => router.push('/admin'),
          openEducation: () => router.push('/education'),
          openCommunity: () => router.push('/community'),
        }}
      />
    </Screen>
  );
}
