import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { AiConversation } from '../api/contracts';
import { Button } from '../components';
import { useReduceMotion } from '../ui/motion';
import { SwipeSheet } from '../ui/SwipeSheet';
import { colors, radius, sizes, spacing, typography } from '../theme';
import { IconButton } from '../ui/kit';
import { dayGroup } from './chatState';
import { clock, Mono } from './terminal';
import type { Chat } from './useChat';

/** The dialogs of one AI product: open, start a new one, delete one or all (with a confirmation step). */
export function ConversationsSheet({ visible, onClose, chat, title }: { visible: boolean; onClose: () => void; chat: Chat; title: string }) {
  const insets = useSafeAreaInsets();
  const close = onClose;

  const reduceMotion = useReduceMotion();
  return (
    <Modal visible={visible} transparent animationType={reduceMotion ? 'none' : 'slide'} onRequestClose={close}>
      <View style={styles.wrap}>
        <Pressable style={styles.backdrop} accessibilityRole="button" accessibilityLabel="Закрыть список диалогов" onPress={close} />
        <SwipeSheet style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, spacing.lg) }]} onDismiss={close}>
          <View style={styles.head}>
            <View style={styles.headText}>
              <Mono color={colors.textSecondary}>{title}</Mono>
              <Text accessibilityRole="header" style={[typography.title, styles.primary]}>
                Диалоги
              </Text>
            </View>
            <IconButton icon="close" label="Закрыть" onPress={close} />
          </View>
          <Button
            label="Новый диалог"
            onPress={() => {
              chat.startNew();
              close();
            }}
          />
          {chat.notice !== null ? <Text style={[typography.caption, styles.notice]}>{chat.notice}</Text> : null}
          <ConversationList chat={chat} onPicked={close} />
        </SwipeSheet>
      </View>
    </Modal>
  );
}

/**
 * The saved dialogs of one AI product, grouped by day: open, delete one (with a confirmation step),
 * delete all. In the phone sheet and, on a computer, in the side column next to the chat.
 */
export function ConversationList({ chat, onPicked, scroll = true }: { chat: Chat; onPicked?: () => void; scroll?: boolean }) {
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const groups: { label: string; items: AiConversation[] }[] = [];
  for (const conversation of chat.conversations) {
    const label = dayGroup(conversation.updatedAt);
    const group = groups[groups.length - 1];
    if (group !== undefined && group.label === label) group.items.push(conversation);
    else groups.push({ label, items: [conversation] });
  }
  const close = () => {
    setConfirm(null);
    onPicked?.();
  };
  const run = (action: () => Promise<boolean>) => {
    setBusy(true);
    void action().then((done) => {
      setBusy(false);
      if (done) setConfirm(null);
    });
  };
  const Wrap = scroll ? ScrollView : View;
  return (
    <>
          <Wrap style={scroll ? styles.list : undefined} contentContainerStyle={scroll ? styles.listContent : undefined}>
            {chat.conversations.length === 0 ? <Text style={[typography.body, styles.secondary]}>Сохранённых диалогов пока нет. Диалоги хранятся на сервере и доступны после перезапуска и на других устройствах.</Text> : null}
            {groups.map((group) => (
              <View key={group.label} style={styles.group}>
                <Mono>{group.label}</Mono>
                {group.items.map((c) => {
                  const active = c.id === chat.state.conversationId;
                  return (
                    <View key={c.id}>
                      <View style={[styles.row, active && styles.rowActive]}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Открыть диалог: ${c.title}`}
                          accessibilityState={{ selected: active }}
                          onPress={() => {
                            chat.open(c.id);
                            close();
                          }}
                          style={({ pressed }) => [styles.rowMain, pressed && styles.pressed]}
                        >
                          <Text numberOfLines={1} style={[typography.bodyStrong, active ? styles.onLime : styles.primary]}>
                            {c.title}
                          </Text>
                          <Mono color={active ? colors.onSheetMuted : colors.textTertiary}>{`${c.messageCount} сообщ. · ${clock(c.updatedAt)}`}</Mono>
                        </Pressable>
                        <Pressable accessibilityRole="button" accessibilityLabel={`Удалить диалог: ${c.title}`} hitSlop={8} onPress={() => setConfirm(c.id)} style={({ pressed }) => [styles.trash, pressed && styles.pressed]}>
                          <MaterialIcons name="delete-outline" size={20} color={active ? colors.onSheet : colors.textTertiary} />
                        </Pressable>
                      </View>
                      {confirm === c.id ? (
                        <ConfirmRow text="Удалить этот диалог?" busy={busy} onYes={() => run(() => chat.remove(c.id))} onNo={() => setConfirm(null)} />
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ))}
          </Wrap>
          {chat.conversations.length > 0 ? (
            confirm === 'all' ? (
              <ConfirmRow text="Удалить все диалоги? Отменить нельзя." busy={busy} onYes={() => run(chat.removeAll)} onNo={() => setConfirm(null)} />
            ) : (
              <Pressable accessibilityRole="button" onPress={() => setConfirm('all')} hitSlop={8} style={({ pressed }) => [styles.clearAll, pressed && styles.pressed]}>
                <Text style={[typography.bodyStrong, styles.danger]}>Удалить все диалоги</Text>
              </Pressable>
            )
          ) : null}
    </>
  );
}

function ConfirmRow({ text, busy, onYes, onNo }: { text: string; busy: boolean; onYes: () => void; onNo: () => void }) {
  return (
    <View style={styles.confirm} accessibilityRole="alert">
      <Text style={[typography.caption, styles.primary, styles.confirmText]}>{text}</Text>
      <Button label="Удалить" variant="danger" compact loading={busy} onPress={onYes} />
      <Button label="Нет" variant="ghost" compact onPress={onNo} />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: colors.overlay },
  sheet: { maxHeight: '86%', backgroundColor: colors.surface, borderTopLeftRadius: radius.xxl, borderTopRightRadius: radius.xxl, borderWidth: 1, borderColor: colors.hairline, paddingHorizontal: sizes.screenPadding, paddingTop: spacing.sm, gap: spacing.md },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headText: { gap: spacing.xs },
  primary: { color: colors.textPrimary },
  secondary: { color: colors.textSecondary },
  danger: { color: colors.negative },
  notice: { color: colors.warning },
  pressed: { opacity: 0.7 },
  list: { flexGrow: 0 },
  listContent: { gap: spacing.lg, paddingBottom: spacing.sm },
  group: { gap: spacing.xs },
  row: { flexDirection: 'row', alignItems: 'center', borderRadius: radius.xl, backgroundColor: colors.surfaceHigh },
  onLime: { color: colors.onSheet },
  rowActive: { backgroundColor: colors.sheet },
  rowMain: { flex: 1, minHeight: sizes.touchTarget + 8, justifyContent: 'center', gap: 2, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  trash: { width: sizes.touchTarget, height: sizes.touchTarget, alignItems: 'center', justifyContent: 'center' },
  clearAll: { alignSelf: 'center', minHeight: sizes.touchTarget, justifyContent: 'center' },
  confirm: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.sm, flexWrap: 'wrap' },
  confirmText: { flex: 1, minWidth: 140 },
});
