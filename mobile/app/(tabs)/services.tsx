import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { useAuth } from '../../src/auth/AuthProvider';
import { Button, Screen, ScreenHeader } from '../../src/components';
import { useFuturesEntry } from '../../src/futures/useFuturesEntry';
import { useMarketData } from '../../src/providers/MarketsProvider';
import { matchesCatalog, products } from '../../src/services/catalog/catalog';
import { colors, radius, spacing, typography } from '../../src/theme';
import { Card, IconButton, ListRow, Pill, SectionLabel } from '../../src/ui/kit';
import { readable } from '../../src/ui/layout';

export default function ServicesRoute() {
  const router = useRouter();
  const { config } = useAuth();
  const futures = useFuturesEntry();
  const market = useMarketData();
  const [input, setInput] = useState('');
  const query = input.trim();
  const enabled = { assistant: config?.features.aiAssistant === true, community: config?.features.community === true, futures };
  const filtered = products.filter((entry) => (!entry.feature || enabled[entry.feature]) &&
    matchesCatalog(query, entry.title, entry.description, entry.keywords));
  const coins = query ? market.coins.filter((coin) => matchesCatalog(query, coin.name, coin.symbol)).slice(0, 8) : [];
  const available = filtered.filter((entry) => entry.route !== undefined);
  const unavailable = filtered.filter((entry) => entry.route === undefined);
  const marketUnavailable = market.status === 'error';
  return (
    <Screen>
      <ScreenHeader title="Сервисы" />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.content, readable]}>
        <View style={styles.search}>
          <MaterialIcons name="search" size={22} color={colors.textSecondary} />
          <TextInput
            value={input}
            onChangeText={setInput}
            maxLength={100}
            placeholder="Активы, сервисы, настройки"
            accessibilityLabel="Глобальный поиск"
            placeholderTextColor={colors.textTertiary}
            autoCorrect={false}
            returnKeyType="search"
            style={styles.input}
          />
          {input ? <IconButton icon="close" label="Очистить поиск" onPress={() => setInput('')} /> : null}
        </View>
        {coins.length > 0 ? <>
          <SectionLabel>Активы · каталог CoinGecko</SectionLabel>
          <Card>
            {coins.map((coin) => <ListRow key={coin.id} title={coin.name} subtitle={coin.symbol}
              onPress={() => router.push({ pathname: '/coin/[id]', params: { id: coin.id } })} />)}
          </Card>
        </> : null}
        {available.length > 0 ? <>
          <SectionLabel>Продукты и инструменты</SectionLabel>
          <Card>
            {available.map((entry) => <ListRow key={entry.title} icon={entry.icon} title={entry.title} subtitle={entry.description}
              onPress={() => { if (entry.route !== undefined) router.push(entry.route); }} />)}
          </Card>
        </> : null}
        {unavailable.length > 0 ? <>
          <SectionLabel>Закрытые сервисы</SectionLabel>
          <Card>
            {unavailable.map((entry) => <ListRow key={entry.title} icon={entry.icon} title={entry.title} subtitle={entry.description}
              right={<Pill label="Недоступно" tone="warning" />} />)}
          </Card>
        </> : null}
        {query && market.status === 'loading' ? <Text accessibilityLiveRegion="polite" style={styles.note}>
          Загружаем каталог активов…
        </Text> : null}
        {query && marketUnavailable ? <View style={styles.recovery}>
          <Text accessibilityLiveRegion="polite" style={styles.note}>
            Поиск активов временно недоступен. Сервисы и настройки можно искать дальше.
          </Text>
          <Button label="Повторить загрузку активов" onPress={market.reload} variant="secondary" />
        </View> : null}
        {query && filtered.length === 0 && coins.length === 0 && market.status === 'ready'
          ? <Text accessibilityLiveRegion="polite" style={styles.note}>Совпадений нет.</Text> : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xl, gap: spacing.md },
  search: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 50,
    paddingHorizontal: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  input: { ...typography.body, flex: 1, minHeight: 48, color: colors.textPrimary },
  recovery: { gap: spacing.sm },
  note: { ...typography.body, color: colors.textSecondary },
});
