import { useCallback, useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../api/client';
import type { JournalEntry, JournalStats } from '../api/contracts';
import { api } from '../api/runtime';
import { Button, EmptyState, ErrorState, LoadingState } from '../components';
import { colors, numeric, radius, spacing, typography } from '../theme';
import { Banner, Card, Chip, Pill, SectionLabel, TextField } from '../ui/kit';
import { readable } from '../ui/layout';
import { exportFileName, parseTags, tagCloud } from './analyticsModel';
import { orderTypeLabel } from './conditionalForm';
import { exportText } from './exportText';
import { formatAsset, formatDateTime, formatDecimal, formatSigned, formatUsdt, signOf } from './format';
import { useRemote } from './hooks';
import { STATUS_LABEL } from './orderLabels';

/**
 * Phase 11: «Журнал сделок» — every DEMO order that had a fill, with the user's own notes: a comment,
 * tags (the user's «strategies»), entry and exit reasons. Results per tag come from the server (the
 * realized result of sales), and the whole journal can be exported to CSV.
 */
function Editor({ entry, onSaved, onCancel }: { entry: JournalEntry; onSaved: (next: JournalEntry) => void; onCancel: () => void }) {
  const [note, setNote] = useState(entry.note ?? '');
  const [tags, setTags] = useState(entry.tags.join(', '));
  const [entryReason, setEntryReason] = useState(entry.entryReason ?? '');
  const [exitReason, setExitReason] = useState(entry.exitReason ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await api.updateJournal(entry.orderId, { note: note.trim() === '' ? null : note, tags: parseTags(tags), entryReason: entryReason.trim() === '' ? null : entryReason, exitReason: exitReason.trim() === '' ? null : exitReason }));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <View style={styles.editor}>
      <TextField label="Причина входа" value={entryReason} onChangeText={setEntryReason} maxLength={500} placeholder="Например: пробой уровня" />
      <TextField label="Причина выхода" value={exitReason} onChangeText={setExitReason} maxLength={500} placeholder="Например: цель или стоп по плану" />
      <TextField label="Теги через запятую" value={tags} onChangeText={setTags} maxLength={200} placeholder="пробой, свинг" hint="До 8 тегов; по ним считается статистика стратегий" />
      <TextField label="Заметка" value={note} onChangeText={setNote} maxLength={2000} multiline placeholder="Что сработало, что нет" />
      {error !== null ? <Banner tone="error" title="Не сохранено" message={error} /> : null}
      <View style={styles.row}>
        <Button label="Сохранить" onPress={() => void save()} loading={saving} compact />
        <Button label="Отмена" variant="secondary" onPress={onCancel} compact />
      </View>
    </View>
  );
}

function EntryCard({ entry, editing, onEdit, onSaved, onCancel }: { entry: JournalEntry; editing: boolean; onEdit: () => void; onSaved: (e: JournalEntry) => void; onCancel: () => void }) {
  const buy = entry.side === 'BUY';
  const pnl = entry.realizedPnl;
  const base = entry.symbol.replace('USDT', '');
  return (
    <Card style={styles.card}>
      <View style={styles.row}>
        <Pill label={buy ? 'Покупка' : 'Продажа'} tone={buy ? 'positive' : 'negative'} />
        <Text style={[typography.bodyStrong, styles.text, styles.flex]} numberOfLines={1}>
          {entry.symbol.replace('USDT', '/USDT')}
        </Text>
        {pnl !== null ? <Text style={[typography.bodyStrong, numeric, { color: signOf(pnl) > 0 ? colors.positive : signOf(pnl) < 0 ? colors.negative : colors.textPrimary }]}>{formatSigned(pnl)} USDT</Text> : null}
      </View>
      <Text style={[typography.caption, styles.muted]}>
        {formatAsset(entry.filledQuantity, base)} · {formatDateTime(entry.createdAt)} · {orderTypeLabel(entry)} · {STATUS_LABEL[entry.status]} · по {formatDecimal(entry.averagePrice, 2, 2)} · комиссия {formatUsdt(entry.fee, 4)}
      </Text>
      {entry.tags.length > 0 ? (
        <View style={styles.tags}>
          {entry.tags.map((t) => (
            <Text key={t} style={styles.tag}>
              #{t}
            </Text>
          ))}
        </View>
      ) : null}
      {entry.entryReason !== null ? <Text style={[typography.body, styles.text]}>Вход: {entry.entryReason}</Text> : null}
      {entry.exitReason !== null ? <Text style={[typography.body, styles.text]}>Выход: {entry.exitReason}</Text> : null}
      {entry.note !== null ? <Text style={[typography.body, styles.muted]}>{entry.note}</Text> : null}
      {editing ? (
        <Editor entry={entry} onSaved={onSaved} onCancel={onCancel} />
      ) : (
        <Pressable accessibilityRole="button" accessibilityLabel={`${entry.journalUpdatedAt === null ? 'Добавить заметку' : 'Изменить заметку'}: ${buy ? 'покупка' : 'продажа'} ${entry.symbol} ${formatDateTime(entry.createdAt)}`} onPress={onEdit} hitSlop={6} style={({ pressed }) => [styles.edit, pressed && styles.pressed]}>
          <Text style={[typography.label, { color: colors.accent }]}>{entry.journalUpdatedAt === null ? '+ Заметка, теги, причины' : 'Изменить'}</Text>
        </Pressable>
      )}
    </Card>
  );
}

function StatsCard({ stats }: { stats: JournalStats }) {
  if (stats.byTag.length === 0) return <Text style={[typography.caption, styles.muted]}>Отметьте сделки тегами (например «пробой», «новости») — здесь появится результат каждой стратегии.</Text>;
  return (
    <Card>
      {stats.byTag.map((t, i) => (
        <View key={t.tag} style={[styles.statRow, i > 0 && styles.divider]} accessible accessibilityLabel={`Тег ${t.tag}: продаж ${t.sells}, прибыльных ${t.wins}, убыточных ${t.losses}, результат ${formatSigned(t.realizedPnl)} USDT`}>
          <Text style={[typography.bodyStrong, styles.tagStrong, styles.flex]}>#{t.tag}</Text>
          <Text style={[typography.caption, styles.muted]}>
            {t.wins}/{t.losses} · {t.winRatePercent === null ? '—' : `${t.winRatePercent}%`}
          </Text>
          <Text style={[typography.bodyStrong, numeric, { color: signOf(t.realizedPnl) > 0 ? colors.positive : signOf(t.realizedPnl) < 0 ? colors.negative : colors.textPrimary }]}>{formatSigned(t.realizedPnl)}</Text>
        </View>
      ))}
    </Card>
  );
}

export function JournalScreen({ onOpenTrade }: { onOpenTrade: () => void }) {
  const [tag, setTag] = useState<string | null>(null);
  const list = useRemote(() => api.journal({ limit: 200, ...(tag !== null ? { tag } : {}) }), [tag]);
  const stats = useRemote(() => api.journalStats(), []);
  const [editing, setEditing] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const all = useRemote(() => api.journal({ limit: 200 }), []);
  const tags = useMemo(() => tagCloud(all.data?.items ?? []), [all.data]);

  const saved = useCallback(
    (next: JournalEntry) => {
      setEditing(null);
      if (list.data !== null) list.setData({ ...list.data, items: list.data.items.map((e) => (e.orderId === next.orderId ? next : e)) });
      void stats.reload();
      void all.reload();
    },
    [list, stats, all],
  );

  const doExport = async () => {
    setExporting(true);
    setNotice(null);
    try {
      const csv = await api.exportJournal();
      const how = await exportText(exportFileName(new Date()), csv);
      setNotice(how === 'downloaded' ? 'Файл CSV скачан.' : how === 'shared' ? 'CSV передан через «Поделиться».' : null);
    } catch (e) {
      setNotice(describeError(e));
    } finally {
      setExporting(false);
    }
  };

  if (list.data === null && list.loading) return <LoadingState message="Загружаем журнал…" />;
  if (list.data === null) return <ErrorState title="Журнал недоступен" message={list.error?.message} onRetry={() => void list.reload()} />;

  const header = (
    <View style={styles.header}>
      <Text style={[typography.body, styles.muted]}>Все исполненные демо-заявки. Добавьте причины и теги — сервер посчитает результат каждой стратегии по реальным сделкам.</Text>
      {stats.data !== null ? (
        <>
          <SectionLabel>{`Стратегии (теги) · размечено ${stats.data.annotated} из ${stats.data.entries}`}</SectionLabel>
          <StatsCard stats={stats.data} />
        </>
      ) : null}
      <View style={styles.row}>
        <Button label="Экспорт CSV" variant="secondary" onPress={() => void doExport()} loading={exporting} compact accessibilityHint="Весь журнал: даты, пары, цены, результат, теги, причины и заметки" />
      </View>
      {notice !== null ? <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.muted]}>{notice}</Text> : null}
      {tags.length > 0 ? (
        <View style={styles.tags} accessibilityRole="radiogroup" accessibilityLabel="Фильтр по тегу">
          <Chip label="Все" selected={tag === null} onPress={() => setTag(null)} />
          {tags.map((t) => (
            <Chip key={t} label={`#${t}`} selected={tag === t} onPress={() => setTag(tag === t ? null : t)} accessibilityLabel={`Тег ${t}${tag === t ? ', выбран' : ''}`} />
          ))}
        </View>
      ) : null}
    </View>
  );

  return (
    <FlatList
      data={list.data.items}
      keyExtractor={(e) => e.orderId}
      contentContainerStyle={[styles.content, readable]}
      ListHeaderComponent={header}
      ListEmptyComponent={<EmptyState title={tag === null ? 'Сделок пока нет' : `Нет сделок с тегом #${tag}`} message={tag === null ? 'Журнал заполнится после первой исполненной демо-заявки.' : 'Выберите другой тег.'} actionLabel={tag === null ? 'Открыть терминал' : undefined} onAction={tag === null ? onOpenTrade : undefined} />}
      renderItem={({ item }) => <EntryCard entry={item} editing={editing === item.orderId} onEdit={() => setEditing(item.orderId)} onSaved={saved} onCancel={() => setEditing(null)} />}
      refreshControl={<RefreshControl tintColor={colors.accent} refreshing={list.refreshing} onRefresh={() => void Promise.all([list.reload(), stats.reload(), all.reload()])} />}
      ItemSeparatorComponent={() => <View style={styles.sep} />}
    />
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl },
  header: { gap: spacing.md, marginBottom: spacing.md },
  flex: { flex: 1, minWidth: 0 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  card: { gap: spacing.xs },
  tags: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  tag: { color: colors.accent, fontSize: 13, fontWeight: '600', backgroundColor: 'rgba(210, 245, 160, 0.10)', paddingHorizontal: spacing.sm, paddingVertical: 2, borderRadius: radius.pill, overflow: 'hidden' },
  tagStrong: { color: colors.accent },
  edit: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' },
  pressed: { opacity: 0.6 },
  editor: { gap: spacing.sm, marginTop: spacing.sm },
  statRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.sm, minHeight: 44 },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  sep: { height: spacing.sm },
});
