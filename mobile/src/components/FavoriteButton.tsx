import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Pressable, StyleSheet } from 'react-native';

import { colors, sizes } from '../theme';

interface FavoriteButtonProps {
  active: boolean;
  onPress: () => void;
}

/** Звезда «в избранное». Закрашенная — монета уже в избранном, контурная — ещё нет. */
export function FavoriteButton({ active, onPress }: FavoriteButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={active ? 'Убрать из избранного' : 'Добавить в избранное'}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={styles.button}
    >
      <MaterialIcons
        name={active ? 'star' : 'star-border'}
        size={28}
        color={active ? colors.warning : colors.textSecondary}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: sizes.touchTarget,
    height: sizes.touchTarget,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: -12,
  },
});
