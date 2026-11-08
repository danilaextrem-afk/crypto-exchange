import { View } from './react-native';
export const SafeAreaView = ({ style, children }: { style?: unknown; children?: unknown; edges?: unknown }) => <View style={style}>{children as never}</View>;
export const useSafeAreaInsets = () => ({ top: 0, bottom: 0, left: 0, right: 0 });
