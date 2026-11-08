import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { ConverterTheme } from '../theme/converterTheme';

interface Props {
  tone: 'error' | 'warning';
  title: string;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  theme: ConverterTheme;
}

/** Блок с понятным сообщением об ошибке, устаревшем курсе или отсутствии интернета. */
export function StatusBanner({ tone, title, message, actionLabel, onAction, theme }: Props) {
  const background = tone === 'error' ? theme.dangerSurface : theme.warningSurface;
  const accent = tone === 'error' ? theme.danger : theme.warning;

  return (
    <View
      accessibilityRole="alert"
      style={[styles.box, { backgroundColor: background, borderColor: accent }]}
    >
      <Text style={[styles.title, { color: accent }]}>{title}</Text>
      <Text style={[styles.message, { color: theme.textSecondary }]}>{message}</Text>
      {actionLabel && onAction ? (
        <Pressable
          onPress={onAction}
          accessibilityRole="button"
          style={({ pressed }) => [styles.action, { backgroundColor: theme.accent, opacity: pressed ? 0.85 : 1 }]}
        >
          <Text style={[styles.actionText, { color: theme.accentText }]}>{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 6,
  },
  title: { fontSize: 15, fontWeight: '700' },
  message: { fontSize: 13, lineHeight: 18 },
  action: {
    alignSelf: 'flex-start',
    marginTop: 6,
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 12,
  },
  actionText: { fontSize: 14, fontWeight: '600' },
});
