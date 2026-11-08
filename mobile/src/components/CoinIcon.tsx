import { useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';

import { colors, sizes, typography } from '../theme';

interface CoinIconProps {
  imageUrl: string | null;
  symbol: string;
  size?: number;
}

/** Логотип монеты. Если картинки нет или она не загрузилась — круг с тикером. */
export function CoinIcon({ imageUrl, symbol, size = sizes.coinIcon }: CoinIconProps) {
  const [failed, setFailed] = useState(false);
  const shape = { width: size, height: size, borderRadius: size / 2 };

  if (imageUrl === null || failed) {
    return (
      <View style={[styles.placeholder, shape]}>
        <Text style={[typography.label, { color: colors.textSecondary }]}>{symbol.slice(0, 3)}</Text>
      </View>
    );
  }
  return <Image source={{ uri: imageUrl }} style={[styles.image, shape]} onError={() => setFailed(true)} />;
}

const styles = StyleSheet.create({
  placeholder: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceElevated,
  },
  image: { backgroundColor: colors.surfaceElevated },
});
