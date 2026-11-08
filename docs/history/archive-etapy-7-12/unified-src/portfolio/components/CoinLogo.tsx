import React, { useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { portfolioTheme as t } from '../theme';

interface Props {
  uri: string | null;
  symbol: string;
  size?: number;
}

export function CoinLogo({ uri, symbol, size = 40 }: Props) {
  const [failed, setFailed] = useState(false);
  const radius = size / 2;

  if (uri && !failed) {
    return (
      <Image
        source={{ uri }}
        style={{ width: size, height: size, borderRadius: radius, backgroundColor: t.colors.surfaceRaised }}
        onError={() => setFailed(true)}
        accessibilityIgnoresInvertColors
      />
    );
  }
  return (
    <View style={[styles.fallback, { width: size, height: size, borderRadius: radius }]}>
      <Text style={[styles.letter, { fontSize: size * 0.4 }]}>
        {symbol.slice(0, 1).toUpperCase() || '?'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fallback: { backgroundColor: t.colors.surfaceRaised, alignItems: 'center', justifyContent: 'center' },
  letter: { color: t.colors.accent, fontWeight: '700' },
});
