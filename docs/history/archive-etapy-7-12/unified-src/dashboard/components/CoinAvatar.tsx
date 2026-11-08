import { useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';

import { dashboardColors } from '../theme';

interface CoinAvatarProps {
  imageUrl?: string | null;
  symbol: string;
  size?: number;
}

/** Логотип монеты; если картинки нет или она не загрузилась — круг с первой буквой тикера. */
export function CoinAvatar({ imageUrl, symbol, size = 36 }: CoinAvatarProps) {
  const [failed, setFailed] = useState(false);
  const box = { width: size, height: size, borderRadius: size / 2 };
  if (imageUrl && !failed) {
    return <Image source={{ uri: imageUrl }} style={box} onError={() => setFailed(true)} accessibilityLabel={symbol} />;
  }
  return (
    <View style={[styles.fallback, box]}>
      <Text style={[styles.letter, { fontSize: size * 0.42 }]}>{symbol.slice(0, 1).toUpperCase()}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fallback: { backgroundColor: dashboardColors.surfaceElevated, alignItems: 'center', justifyContent: 'center' },
  letter: { color: dashboardColors.textSecondary, fontWeight: '700' },
});
