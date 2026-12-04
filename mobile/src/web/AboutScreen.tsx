import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import Constants from 'expo-constants';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { useAuth } from '../auth/AuthProvider';
import { colors, elevation, numeric, radius, spacing, typography } from '../theme';
import { formatDecimal } from '../trading/format';
import { Panel, Pill } from '../ui/kit';
import { useLayout } from '../ui/layout';

type IconName = keyof typeof MaterialIcons.glyphMap;

/**
 * «О платформе»: what VeltriX is and is not, how its prices are made, what the AI products may do,
 * and how data is protected. Every number on this page comes from the server configuration.
 */
export function AboutScreen() {
  const { config } = useAuth();
  const { desktop } = useLayout();
  const version = Constants.expoConfig?.version ?? '—';
  const spread = config === null ? '—' : `${formatDecimal(config.spread.askPercent, 4)}%`;
  const fee = config === null ? '—' : `${formatDecimal(config.demo.feePercent, 4)}%`;
  const start = config === null ? '—' : `${formatDecimal(config.demo.initialQuoteBalance, 0)} ${config.quoteAsset}`;
  const pairs = config?.pairs.map((p) => `${p.baseAsset}/${p.quoteAsset}`).join(' · ') ?? '—';

  const facts: { label: string; value: string }[] = [
    { label: 'Торговые пары', value: pairs },
    { label: 'Спред VeltriX', value: spread },
    { label: 'Комиссия демо-сделки', value: fee },
    { label: 'Стартовый демо-баланс', value: start },
    { label: 'Источник цен DEMO', value: config?.dataMode === 'simulated' ? 'Имитация Bybit (разработка)' : 'Bybit, публичный поток' },
    { label: 'Версия', value: version },
  ];

  const blocks: { icon: IconName; title: string; text: string }[] = [
    { icon: 'candlestick-chart', title: 'Демо-терминал', text: 'Стакан и котировки приходят из публичного потока Bybit. Свечи, статистика 24 ч и лента сделок — из публичного API Bybit, обзор рынка — CoinGecko. Каждое число подписано источником и возрастом.' },
    { icon: 'price-change', title: 'Как формируется цена в DEMO', text: `Покупка = лучшая цена продажи Bybit + спред ${spread}, продажа = лучшая цена покупки − спред; округление до шага цены в пользу VeltriX. Демо-заявки исполняются по уровням стакана, начиная с лучшего.` },
    { icon: 'savings', title: 'Только DEMO', text: 'Виртуальный баланс, без реальных денег, депозитов, выводов, кошельков и ключей. Заявки не отправляются на биржу. Сбросить счёт можно в портфеле.' },
    { icon: 'auto-awesome', title: 'AI Assistant', text: 'Объясняет функции, термины и ваш демо-портфель по цифрам, которые сервер прикладывает к вопросу. Не совершает сделок, не даёт инвестиционных советов, не выдумывает цены и новости.' },
    { icon: 'support-agent', title: 'AI Support', text: 'Помогает со входом, аккаунтом, заявками и ошибками по справке VeltriX, ведёт историю диалогов и передаёт сложный вопрос оператору в виде обращения со статусом.' },
    { icon: 'shield', title: 'Защита данных', text: 'Пароли хранятся как scrypt-хеши, в базе — только хеши сессий. На сайте сессия в cookie HttpOnly/Secure/SameSite=Strict, в приложении — в защищённом хранилище телефона. Ключи ИИ живут только на сервере.' },
  ];

  return (
    <ScrollView contentContainerStyle={[styles.content, desktop && styles.wide]}>
      <View style={styles.hero}>
        <Text style={[typography.micro, styles.eyebrow]}>О платформе</Text>
        <Text accessibilityRole="header" style={[desktop ? typography.hero : typography.display, styles.title]}>
          Профессиональный терминал. <Text style={{ color: colors.accent }}>Без риска.</Text>
        </Text>
        <Text style={[typography.body, styles.lead]}>
          VeltriX — демонстрационная криптоплатформа: настоящий рынок, настоящие инструменты трейдера и виртуальные деньги. Сайт и Android-приложение работают с одним сервером и одним аккаунтом.
        </Text>
        <View style={styles.pills}>
          <Pill label="DEMO" tone="warning" />
          <Pill label="Сайт + Android" tone="accent" />
          <Pill label="2 AI-продукта" tone="info" />
        </View>
      </View>

      <View style={[styles.grid, desktop && styles.gridWide]}>
        {blocks.map((b) => (
          <View key={b.title} style={[styles.block, desktop && styles.blockWide]}>
            <View style={styles.icon}>
              <MaterialIcons name={b.icon} size={20} color={colors.accent} />
            </View>
            <Text style={[typography.heading, styles.title]}>{b.title}</Text>
            <Text style={[typography.caption, styles.muted]}>{b.text}</Text>
          </View>
        ))}
      </View>

      <Panel title="Параметры этого сервера" style={styles.facts}>
        {facts.map((f) => (
          <View key={f.label} style={styles.fact}>
            <Text style={[typography.caption, styles.muted, styles.flex]}>{f.label}</Text>
            <Text style={[typography.bodyStrong, numeric, styles.title]}>{f.value}</Text>
          </View>
        ))}
      </Panel>

      <Text style={[typography.caption, styles.footnote]}>
        VeltriX не является брокером или биржей и не даёт инвестиционных рекомендаций. Котировки — публичные данные, демо-сделки виртуальны.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl, gap: spacing.xl },
  wide: { width: '100%', maxWidth: 1180, alignSelf: 'center', paddingHorizontal: spacing.xl, paddingTop: spacing.xxl },
  hero: { gap: spacing.md, maxWidth: 820 },
  eyebrow: { color: colors.accent },
  title: { color: colors.textPrimary },
  lead: { color: colors.textSecondary, fontSize: 17, lineHeight: 26 },
  pills: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
  grid: { gap: spacing.md },
  gridWide: { flexDirection: 'row', flexWrap: 'wrap' },
  block: { gap: spacing.sm, padding: spacing.lg, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.hairlineStrong, backgroundColor: colors.surface, boxShadow: elevation.panel },
  blockWide: { width: '32%', flexGrow: 1, minWidth: 280 },
  icon: { width: 38, height: 38, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.accentSoft, borderWidth: 1, borderColor: 'rgba(198, 255, 0, 0.18)' },
  muted: { color: colors.textSecondary },
  facts: {},
  fact: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.hairline },
  flex: { flex: 1 },
  footnote: { color: colors.textTertiary },
});
