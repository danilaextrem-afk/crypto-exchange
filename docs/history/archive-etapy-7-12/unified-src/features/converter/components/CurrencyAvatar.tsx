import React, { useEffect, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';

import type { ConverterTheme } from '../theme/converterTheme';
import type { Currency } from '../types/converter';

interface Props {
  currency: Currency;
  size?: number;
  theme: ConverterTheme;
}

/** Логотип монеты; если его нет или он не загрузился — круг с буквой/знаком валюты. */
export function CurrencyAvatar({ currency, size = 36, theme }: Props) {
  const image = currency.kind === 'crypto' ? currency.image ?? null : null;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [image]);

  const dimension = { width: size, height: size, borderRadius: size / 2 };

  if (image && !failed) {
    return (
      <Image
        source={{ uri: image }}
        style={[dimension, { backgroundColor: theme.surfaceAlt }]}
        resizeMode="contain"
        onError={() => setFailed(true)}
        accessibilityIgnoresInvertColors
      />
    );
  }

  const label = currency.kind === 'fiat' ? currency.sign : currency.symbol.charAt(0).toUpperCase();
  return (
    <View style={[styles.fallback, dimension, { backgroundColor: theme.surfaceAlt, borderColor: theme.border }]}>
      <Text style={[styles.fallbackText, { color: theme.textSecondary, fontSize: size * 0.45 }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fallback: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
  },
  fallbackText: {
    fontWeight: '700',
  },
});
