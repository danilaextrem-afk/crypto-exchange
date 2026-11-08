import { Image, StyleSheet, Text, View } from 'react-native';

import { colors, spacing } from '../theme';

const MARK = require('../../assets/icon.png') as number;

/** The VeltriX mark (lime V with the bar) and wordmark. One brand, the same in the app and on the site. */
export function BrandMark({ size = 32, wordmark = true }: { size?: number; wordmark?: boolean }) {
  return (
    <View style={styles.row} accessibilityRole="header" accessibilityLabel="VeltriX">
      <Image source={MARK} style={{ width: size, height: size, borderRadius: size * 0.22 }} accessibilityIgnoresInvertColors />
      {wordmark ? (
        <Text style={[styles.word, { fontSize: size * 0.62 }]}>
          Veltri<Text style={styles.x}>X</Text>
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  word: { color: colors.textPrimary, fontWeight: '800', letterSpacing: -0.5 },
  x: { color: colors.accent },
});
