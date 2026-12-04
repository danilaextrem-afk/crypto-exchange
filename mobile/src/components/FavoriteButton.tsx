import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { Pressable, StyleSheet } from 'react-native';

import { colors, sizes } from '../theme';
import { tapHaptic } from '../ui/motion';

interface FavoriteButtonProps {
  active: boolean;
  onPress: () => void;
  coinName?: string;
  disabled?: boolean;
}

/** Звезда «в избранное». Закрашенная — монета уже в избранном, контурная — ещё нет. */
export function FavoriteButton({ active, onPress, coinName, disabled }: FavoriteButtonProps) {
  const action = active ? 'Убрать из избранного' : 'Добавить в избранное';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={coinName ? `${action}: ${coinName}` : action}
      accessibilityState={{ selected: active, disabled }}
      disabled={disabled}
      onPressIn={() => tapHaptic()}
      onPress={onPress}
      style={[styles.button, coinName === undefined && styles.headerButton]}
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
  },
  headerButton: { marginRight: -12 },
});
