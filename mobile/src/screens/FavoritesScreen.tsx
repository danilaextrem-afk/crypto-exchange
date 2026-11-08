import { FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';

import { CoinCard, EmptyState, ErrorState, LoadingState, Screen, ScreenHeader } from '../components';
import { useFavoriteCoins } from '../hooks/useFavoriteCoins';
import { useFavorites } from '../providers/FavoritesProvider';
import { describeMarketError } from '../services/marketApi';
import { colors, radius, sizes, spacing, typography } from '../theme';
import type { Coin } from '../types/market';
import { readable } from '../ui/layout';

interface FavoritesScreenProps {
  /** Открытие страницы монеты. */
  onCoinPress?: (coin: Coin) => void;
  /** Переход на вкладку «Рынок» из пустого состояния. Если не передан, кнопки нет. */
  onOpenMarkets?: () => void;
  /** Back button (the screen opens above the tabs in 1.0). */
  onBack?: () => void;
}

/** Небольшое предупреждение над списком (проблема не блокирует работу). */
function Notice({ message }: { message: string }) {
  return (
    <View accessibilityRole="alert" style={styles.notice}>
      <Text style={[typography.caption, { color: colors.warning }]}>{message}</Text>
    </View>
  );
}

export default function FavoritesScreen({ onCoinPress, onOpenMarkets, onBack }: FavoritesScreenProps) {
  const { coins, status, isRefreshing, error, unavailableCount, reload } = useFavoriteCoins();
  const { storageError } = useFavorites();

  const subtitle = status === 'ready' ? `Монет: ${coins.length}` : 'Ваши отмеченные монеты';

  const notices = (
    <View>
      {storageError === 'load' ? (
        <Notice message="Не удалось загрузить избранное: нет связи с сервером. Мы попробуем снова, когда вы вернётесь в приложение." />
      ) : null}
      {storageError === 'save' ? (
        <Notice message="Не удалось сохранить избранное на сервере. Проверьте связь: изменение отправится со следующей отметкой." />
      ) : null}
      {status === 'ready' && unavailableCount > 0 ? (
        <Notice message={`Не удалось получить данные по монетам: ${unavailableCount}. Потяните вниз, чтобы повторить.`} />
      ) : null}
    </View>
  );

  return (
    <Screen>
      <ScreenHeader title="Избранное" subtitle={subtitle} onBack={onBack} />
      {status === 'loading' ? (
        <View>
          {notices}
          <LoadingState message="Загружаем избранное…" />
        </View>
      ) : null}
      {status === 'empty' ? (
        <View>
          {notices}
          <EmptyState
            title="В избранном пока пусто"
            message="Откройте страницу монеты и нажмите на звезду, чтобы добавить её сюда."
            actionLabel={onOpenMarkets ? 'Открыть рынок' : undefined}
            onAction={onOpenMarkets}
          />
        </View>
      ) : null}
      {status === 'error' ? (
        <View>
          {notices}
          <ErrorState {...describeMarketError(error?.kind ?? 'network')} onRetry={reload} />
        </View>
      ) : null}
      {status === 'ready' ? (
        <FlatList
          data={coins}
          keyExtractor={(coin) => coin.id}
          renderItem={({ item }) => <CoinCard coin={item} onPress={onCoinPress} showRank={false} />}
          ItemSeparatorComponent={Separator}
          ListHeaderComponent={notices}
          contentContainerStyle={[styles.listContent, readable]}
          refreshControl={
            <RefreshControl
              refreshing={isRefreshing}
              onRefresh={reload}
              tintColor={colors.accent}
              colors={[colors.accent]}
              progressBackgroundColor={colors.surfaceElevated}
            />
          }
        />
      ) : null}
    </Screen>
  );
}

function Separator() {
  return <View style={styles.separator} />;
}

const styles = StyleSheet.create({
  listContent: { paddingBottom: spacing.xxxl },
  separator: { height: spacing.sm },
  notice: {
    marginHorizontal: sizes.screenPadding,
    marginBottom: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.warningMuted,
  },
});
