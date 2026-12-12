/**
 * SIMPLIFIED stand-ins for the React / React Native / Expo type packages, used ONLY because the
 * npm registry is not reachable in the environment where VeltriX 1.0 was built.
 *
 * What this check catches: wrong imports and exports between our own files, wrong props of our
 * own components, misuse of our API types, null/undefined mistakes, hook signatures.
 * What it does NOT catch: wrong props of React Native components (they are typed `any` here).
 * The real check is `npx tsc --noEmit` inside mobile/ after `npm install` (see docs/DEPLOYMENT.md).
 */
declare module 'react' {
  export type ReactNode = unknown;
  export type ReactElement = JSX.Element;
  export type Dispatch<A> = (value: A) => void;
  export type SetStateAction<S> = S | ((prev: S) => S);
  export function useState<T>(init: T | (() => T)): [T, Dispatch<SetStateAction<T>>];
  export function useState<T = undefined>(): [T | undefined, Dispatch<SetStateAction<T | undefined>>];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T;
  export function useRef<T>(init: T): { current: T };
  export function useRef<T>(init: T | null): { current: T | null };
  export function useMemo<T>(fn: () => T, deps: readonly unknown[]): T;
  export function isValidElement<P = unknown>(value: unknown): value is JSX.Element & { props: P };
  export function cloneElement<P>(element: JSX.Element & { props: P }, props?: Partial<P>): JSX.Element;
  export interface Context<T> {
    Provider: (props: { value: T; children?: ReactNode }) => JSX.Element;
  }
  export function createContext<T>(value: T): Context<T>;
  export function useContext<T>(ctx: Context<T>): T;
  export function memo<P>(component: (props: P) => unknown, eq?: (a: P, b: P) => boolean): (props: P) => JSX.Element;
  export function useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, get: () => T, getServer?: () => T): T;
  export function useReducer<S, A>(reducer: (state: S, action: A) => S, initial: S): [S, (action: A) => void];
  export const Fragment: (props: { children?: ReactNode }) => JSX.Element;
  export namespace JSX {
    interface Element {}
    interface IntrinsicElements {}
    interface ElementChildrenAttribute { children: {} }
    interface IntrinsicAttributes { key?: string | number | null }
  }
}
declare namespace React {
  type ReactNode = unknown;
}
declare module 'react/jsx-runtime' {
  export const jsx: unknown;
  export const jsxs: unknown;
  export const Fragment: unknown;
  export namespace JSX {
    interface Element {}
    interface IntrinsicElements {}
    interface ElementChildrenAttribute { children: {} }
    interface IntrinsicAttributes { key?: string | number | null }
  }
}
declare module 'react-native' {
  type Loose = (props: any) => any;
  export type LayoutChangeEvent = { nativeEvent: { layout: { x: number; y: number; width: number; height: number } } };
  export type NativeTouch = { locationX: number; locationY: number; pageX: number; pageY: number };
  export type GestureResponderEvent = { nativeEvent: NativeTouch & { touches: NativeTouch[] } };
  export type PanResponderGestureState = { dx: number; dy: number; vx: number; vy: number; numberActiveTouches: number };
  type Handlers = {
    onLayout?: (event: LayoutChangeEvent) => void;
    onPress?: (event: GestureResponderEvent) => void;
    onLongPress?: (event: GestureResponderEvent) => void;
    onChangeText?: (text: string) => void;
    onValueChange?: (value: boolean) => void;
    onSubmitEditing?: (event: unknown) => void;
    onFocus?: (event: unknown) => void;
    onBlur?: (event: unknown) => void;
    onRefresh?: () => void;
    onRequestClose?: () => void;
  };
  type Props = Handlers & { [prop: string]: any };
  export interface View { measure(callback: (...bounds: number[]) => void): void }
  export const View: (props: Props) => any;
  export const Text: (props: Props) => any;
  type StyleValue = object | readonly unknown[] | null | false | undefined;
  export type PressableProps = Handlers & { style?: StyleValue | ((state: { pressed: boolean }) => StyleValue); children?: unknown; [prop: string]: any };
  export const Pressable: (props: PressableProps) => any;
  export interface ScrollView { scrollTo(options: { x?: number; y?: number; animated?: boolean }): void; scrollToEnd(options?: { animated?: boolean }): void }
  export const ScrollView: Loose;
  export const TextInput: (props: Props) => any;
  export const RefreshControl: Loose;
  export const ActivityIndicator: Loose;
  export interface FlatList<T> { scrollToEnd(options?: { animated?: boolean }): void; readonly __item?: T }
  export function FlatList<T>(props: Handlers & { data: readonly T[] | null | undefined; renderItem: (info: { item: T; index: number }) => unknown; keyExtractor?: (item: T, index: number) => string; [prop: string]: any }): any;
  export const Image: Loose;
  export const Modal: Loose;
  export const Switch: Loose;
  export const KeyboardAvoidingView: Loose;
  export const Platform: { OS: 'ios' | 'android' | 'web'; select<T>(o: Record<string, T>): T };
  export const Alert: { alert(title: string, message?: string, buttons?: Array<{ text: string; style?: 'cancel' | 'destructive' | 'default'; onPress?: () => void }>): void };
  export const Share: { share(content: { message: string; title?: string; url?: string }): Promise<{ action: string; activityType?: string | null }>; sharedAction: string; dismissedAction: string };
  export const Linking: { openURL(url: string): Promise<unknown>; openSettings(): Promise<unknown> };
  export const AppState: { currentState: string; addEventListener(event: 'change', fn: (state: string) => void): { remove(): void } };
  export const StatusBar: ((props: any) => any) & { currentHeight?: number };
  export const Keyboard: any;
  export const AccessibilityInfo: {
    isReduceMotionEnabled(): Promise<boolean>;
    addEventListener(event: 'reduceMotionChanged', handler: (enabled: boolean) => void): { remove(): void };
  };
  export const Dimensions: any;
  export const PanResponder: {
    create(config: {
      onStartShouldSetPanResponder?: (event: GestureResponderEvent, state: PanResponderGestureState) => boolean;
      onMoveShouldSetPanResponder?: (event: GestureResponderEvent, state: PanResponderGestureState) => boolean;
      onPanResponderGrant?: (event: GestureResponderEvent) => void;
      onPanResponderMove?: (event: GestureResponderEvent, state: PanResponderGestureState) => void;
      onPanResponderRelease?: (event: GestureResponderEvent, state: PanResponderGestureState) => void;
      onPanResponderTerminate?: () => void;
      [key: string]: unknown;
    }): { panHandlers: Record<string, unknown> };
  };
  export namespace Animated {
    class Value {
      constructor(value: number);
      setValue(value: number): void;
    }
    interface CompositeAnimation {
      start(cb?: () => void): void;
      stop(): void;
    }
    const View: Loose;
    function timing(value: Value, config: { toValue: number; duration: number; useNativeDriver: boolean }): CompositeAnimation;
    function spring(value: Value, config: { toValue: number; damping?: number; stiffness?: number; mass?: number; isInteraction?: boolean; useNativeDriver: boolean }): CompositeAnimation;
    function sequence(animations: CompositeAnimation[]): CompositeAnimation;
    function delay(ms: number): CompositeAnimation;
    function loop(animation: CompositeAnimation): CompositeAnimation;
  }
  export const StyleSheet: { create<T>(styles: T): T; hairlineWidth: number; absoluteFill: object; absoluteFillObject: object; flatten(s: unknown): any };
  export type StyleProp<T> = T | readonly unknown[] | false | null | undefined | unknown;
  export type ViewStyle = Record<string, unknown>;
  export type TextStyle = Record<string, unknown>;
  export type ImageStyle = Record<string, unknown>;
  export function useColorScheme(): 'light' | 'dark' | null;
  export function useWindowDimensions(): { width: number; height: number };
  export type ListRenderItem<T> = (info: { item: T; index: number }) => any;
  export type TextInputProps = Handlers & {
    value?: string;
    defaultValue?: string;
    placeholder?: string;
    placeholderTextColor?: string;
    selectionColor?: string;
    keyboardType?: 'default' | 'number-pad' | 'decimal-pad' | 'numeric' | 'email-address' | 'phone-pad' | 'url';
    autoCapitalize?: 'none' | 'sentences' | 'words' | 'characters';
    autoComplete?: string;
    autoCorrect?: boolean;
    autoFocus?: boolean;
    textContentType?: string;
    secureTextEntry?: boolean;
    multiline?: boolean;
    maxLength?: number;
    returnKeyType?: 'done' | 'go' | 'next' | 'search' | 'send';
    editable?: boolean;
    accessibilityLabel?: string;
    style?: unknown;
  };
  export type ViewProps = any;
}
declare module 'react-native-safe-area-context' {
  export const SafeAreaView: (props: any) => any;
  export function useSafeAreaInsets(): { top: number; bottom: number; left: number; right: number };
}
declare module '@react-native-async-storage/async-storage' {
  const AsyncStorage: { getItem(k: string): Promise<string | null>; setItem(k: string, v: string): Promise<void>; removeItem(k: string): Promise<void>; getAllKeys(): Promise<readonly string[]> };
  export default AsyncStorage;
}
declare module 'expo-secure-store' {
  export function getItemAsync(key: string): Promise<string | null>;
  export function setItemAsync(key: string, value: string): Promise<void>;
  export function deleteItemAsync(key: string): Promise<void>;
  export function getItem(key: string): string | null;
  export function setItem(key: string, value: string): void;
}
declare module 'expo-constants' {
  const Constants: { expoConfig: { version?: string; name?: string } | null };
  export default Constants;
}
declare module '@expo/vector-icons/MaterialIcons' {
  const Icon: ((props: { name: string; size?: number; color?: string }) => any) & { glyphMap: Record<string, number> };
  export default Icon;
}
declare module 'expo-router' {
  export type Href = string | { pathname: string; params?: Record<string, string> };
  export function Link(props: { href: Href; asChild?: boolean; children?: unknown }): any;
  export const Tabs: ((props: any) => any) & { Screen: (props: any) => any };
  export const Stack: ((props: any) => any) & { Screen: (props: any) => any };
  export interface Router {
    push(href: Href): void;
    replace(href: Href): void;
    navigate(href: Href): void;
    back(): void;
    canGoBack(): boolean;
  }
  export function useRouter(): Router;
  export function useSegments(): string[];
  export function usePathname(): string;
  export function useLocalSearchParams<T>(): T;
  export function useFocusEffect(fn: () => unknown): void;
}
declare module 'expo-status-bar' {
  export const StatusBar: (props: any) => any;
}
declare module 'expo-notifications' {
  export const AndroidImportance: { MAX: number; HIGH: number; DEFAULT: number };
  export const PermissionStatus: { GRANTED: 'granted'; DENIED: 'denied'; UNDETERMINED: 'undetermined' };
  export function setNotificationHandler(h: unknown): void;
  export function setNotificationChannelAsync(id: string, c: unknown): Promise<unknown>;
  export function getPermissionsAsync(): Promise<{ status: string; granted: boolean; canAskAgain: boolean }>;
  export function requestPermissionsAsync(): Promise<{ status: string; granted: boolean; canAskAgain: boolean }>;
  export function scheduleNotificationAsync(r: { content: { title: string; body: string; data?: Record<string, unknown> }; trigger: unknown }): Promise<string>;
  export function addNotificationResponseReceivedListener(fn: (r: any) => void): { remove(): void };
}
declare const process: { env: Record<string, string | undefined> };
declare module 'expo-local-authentication' {
  export enum SecurityLevel { NONE = 0, SECRET = 1, BIOMETRIC_WEAK = 2, BIOMETRIC_STRONG = 3 }
  export function hasHardwareAsync(): Promise<boolean>;
  export function isEnrolledAsync(): Promise<boolean>;
  export function supportedAuthenticationTypesAsync(): Promise<number[]>;
  export function getEnrolledLevelAsync(): Promise<SecurityLevel>;
  export function authenticateAsync(options?: { promptMessage?: string; cancelLabel?: string; disableDeviceFallback?: boolean }): Promise<{ success: boolean; error?: string }>;
}

// Metro resolves static image assets to an opaque native resource identifier.
declare function require(asset: `${string}.png`): number;
declare module 'expo-haptics' {
  export enum ImpactFeedbackStyle { Light = 'light', Medium = 'medium', Heavy = 'heavy', Rigid = 'rigid', Soft = 'soft' }
  export function impactAsync(style?: ImpactFeedbackStyle): Promise<void>;
}
