/**
 * React Native -> DOM layer used only by the browser preview. It covers the primitives and style
 * props the VeltriX screens use; it is not a general react-native-web.
 */
import { Children, createContext, forwardRef, isValidElement, useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { alerts } from './bus';
import type { AlertButton } from './bus';

type Style = Record<string, unknown>;
const ReactDOM = (globalThis as unknown as { ReactDOM: { createPortal(node: ReactNode, el: Element): ReactNode } }).ReactDOM;

export function flattenStyle(style: unknown): Style {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  if (typeof style === 'object') return style as Style;
  return {};
}

const UNITLESS = new Set(['flexGrow', 'flexShrink', 'fontWeight', 'opacity', 'zIndex', 'aspectRatio']);
const px = (v: unknown) => (typeof v === 'number' ? `${v}px` : (v as string));

export function toCss(rn: Style): CSSProperties {
  const css: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rn)) {
    if (value === undefined || value === null || value === false) continue;
    switch (key) {
      case 'paddingHorizontal': css.paddingLeft = px(value); css.paddingRight = px(value); break;
      case 'paddingVertical': css.paddingTop = px(value); css.paddingBottom = px(value); break;
      case 'marginHorizontal': css.marginLeft = px(value); css.marginRight = px(value); break;
      case 'marginVertical': css.marginTop = px(value); css.marginBottom = px(value); break;
      case 'flex':
        if (typeof value === 'number') { css.flexGrow = value; css.flexShrink = value > 0 ? 1 : 0; css.flexBasis = value > 0 ? '0%' : 'auto'; }
        break;
      case 'fontVariant': css.fontVariantNumeric = Array.isArray(value) ? value.join(' ') : value; break;
      case 'transform':
        if (Array.isArray(value)) css.transform = value.map((t: Record<string, unknown>) => Object.entries(t).map(([k, v]) => `${k}(${typeof v === 'number' && (k.startsWith('translate')) ? `${v}px` : v})`).join(' ')).join(' ');
        break;
      case 'elevation': case 'shadowColor': case 'shadowOffset': case 'shadowOpacity': case 'shadowRadius':
      case 'includeFontPadding': case 'textAlignVertical': case 'resizeMode': case 'tintColor': break;
      default: css[key] = typeof value === 'number' && !UNITLESS.has(key) ? `${value}px` : value;
    }
  }
  return css as CSSProperties;
}

const ROLE: Record<string, string> = { header: 'heading', button: 'button', image: 'img', switch: 'switch', tab: 'tab', link: 'link', search: 'search', alert: 'alert' };

function a11y(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof props.accessibilityLabel === 'string') out['aria-label'] = props.accessibilityLabel;
  if (typeof props.testID === 'string') out['data-testid'] = props.testID;
  if (typeof props.role === 'string') out.role = props.role;
  else if (typeof props.accessibilityRole === 'string' && ROLE[props.accessibilityRole]) out.role = ROLE[props.accessibilityRole];
  if (typeof props['aria-current'] === 'string') out['aria-current'] = props['aria-current'];
  const state = props.accessibilityState as Record<string, boolean> | undefined;
  if (state?.disabled) out['aria-disabled'] = true;
  if (state?.selected !== undefined) out['aria-pressed'] = state.selected;
  if (state?.checked !== undefined) out['aria-checked'] = state.checked;
  if (state?.busy) out['aria-busy'] = true;
  return out;
}

interface BaseProps { style?: unknown; children?: ReactNode; [key: string]: unknown }

type LayoutEvent = { nativeEvent: { layout: { x: number; y: number; width: number; height: number } } };

export function View({ style, children, pointerEvents, onLayout, ...rest }: BaseProps & { onLayout?: (e: LayoutEvent) => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const css = toCss(flattenStyle(style));
  if (pointerEvents === 'none') css.pointerEvents = 'none';
  // As in React Native: onLayout fires on mount and when the frame (position or size) CHANGES — not on
  // every render. The handler is read through a ref, so an inline function does not re-fire it.
  const handler = useRef(onLayout);
  handler.current = onLayout;
  const last = useRef('');
  const has = onLayout !== undefined;
  const check = () => {
    const el = ref.current;
    if (!el || !handler.current) return;
    const layout = { x: el.offsetLeft, y: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
    const key = `${layout.x}:${layout.y}:${layout.width}:${layout.height}`;
    if (key === last.current) return;
    last.current = key;
    handler.current({ nativeEvent: { layout } });
  };
  useEffect(() => {
    if (has) check();
  });
  useEffect(() => {
    const el = ref.current;
    if (!has || !el) return undefined;
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [has]);
  return <div ref={ref} className="rn-v" style={css} {...a11y(rest)}>{children}</div>;
}

const InText = createContext(false);

/**
 * React Native shrinks one-line text with adjustsFontSizeToFit (down to minimumFontScale) when it
 * does not fit the width it gets; same here. Re-fitted whenever that width changes, so a first
 * measurement taken mid-layout does not leave the text small.
 */
function useFitText(enabled: boolean, minimumFontScale: number, styleFontSize: unknown) {
  // The font size React put in the inline style: restored before each fit (clearing it would drop it).
  const initial = typeof styleFontSize === 'number' ? `${styleFontSize}px` : typeof styleFontSize === 'string' ? styleFontSize : '';
  const ref = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || el === null) return;
    const fit = () => {
      el.style.fontSize = initial;
      if (el.clientWidth === 0) return;
      const base = parseFloat(getComputedStyle(el).fontSize);
      let size = base;
      // Fractional widths: scrollWidth/clientWidth are rounded to whole pixels, while the ellipsis
      // already appears when the text is half a pixel too wide.
      const range = document.createRange();
      const textWidth = () => {
        range.selectNodeContents(el);
        return range.getBoundingClientRect().width;
      };
      const style = getComputedStyle(el);
      const room = el.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      while (textWidth() > room + 0.05 && size > base * minimumFontScale) {
        size -= 0.5;
        el.style.fontSize = `${size}px`;
      }
    };
    fit();
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (Math.abs(el.clientWidth - lastWidth) < 0.5) return;
      lastWidth = el.clientWidth;
      fit();
    });
    observer.observe(el);
    // Glyph widths change when the web font finishes loading: fit again then.
    let alive = true;
    void document.fonts?.ready.then(() => {
      if (alive) fit();
    });
    return () => {
      alive = false;
      observer.disconnect();
    };
  });
  return ref;
}

export function Text({ style, children, numberOfLines, onPress, adjustsFontSizeToFit, minimumFontScale, ...rest }: BaseProps) {
  const nested = useContext(InText);
  const css = toCss(flattenStyle(style));
  const fitRef = useFitText(numberOfLines === 1 && adjustsFontSizeToFit === true, typeof minimumFontScale === 'number' ? minimumFontScale : 0.5, css.fontSize);
  // Like React Native, a one-line text never gets wider than its parent; it is cut (or shrunk) instead.
  if (numberOfLines === 1) Object.assign(css, { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: css.maxWidth ?? '100%' });
  else if (typeof numberOfLines === 'number' && numberOfLines > 1) Object.assign(css, { display: '-webkit-box', WebkitLineClamp: numberOfLines, WebkitBoxOrient: 'vertical', overflow: 'hidden' });
  if (typeof onPress === 'function') css.cursor = 'pointer';
  const props = { className: nested ? 'rn-ti' : 'rn-t', style: css, onClick: typeof onPress === 'function' ? () => (onPress as () => void)() : undefined, ...a11y(rest) };
  return <InText.Provider value={true}>{nested ? <span {...props}>{children}</span> : <div ref={fitRef as never} {...props}>{children}</div>}</InText.Provider>;
}

export function Pressable({ style, children, onPress, disabled, href, ...rest }: BaseProps & { onPress?: () => void; disabled?: boolean; href?: string }) {
  const [pressed, setPressed] = useState(false);
  const resolved = typeof style === 'function' ? (style as (s: { pressed: boolean }) => unknown)({ pressed }) : style;
  const fire = (e?: { stopPropagation(): void }) => { e?.stopPropagation(); if (!disabled) onPress?.(); };
  const Tag = href === undefined ? 'div' : 'a';
  return (
    <Tag
      href={href}
      className="rn-v rn-press"
      role={href === undefined ? 'button' : undefined}
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled ? true : undefined}
      style={{ ...toCss(flattenStyle(resolved)), cursor: disabled ? 'default' : 'pointer', textDecoration: href === undefined ? undefined : 'none' }}
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onClick={(event: MouseEvent<HTMLElement>) => {
        if (href !== undefined) {
          if (disabled) {
            event.preventDefault();
            return;
          }
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
        }
        fire(event);
      }}
      onKeyDown={href === undefined ? (event: KeyboardEvent<HTMLElement>) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          fire();
        }
      } : undefined}
      {...a11y(rest)}
    >
      {typeof children === 'function' ? (children as (s: { pressed: boolean }) => ReactNode)({ pressed }) : children}
    </Tag>
  );
}
export const TouchableOpacity = Pressable;

export const ScrollView = forwardRef(function ScrollView({ style, contentContainerStyle, children, horizontal, onLayout }: BaseProps & { onLayout?: (e: LayoutEvent) => void }, ref) {
  const host = useRef<HTMLDivElement | null>(null);
  useImperativeHandle(ref as never, () => ({
    scrollTo: ({ y = 0, animated = true }: { y?: number; animated?: boolean }) => host.current?.scrollTo({ top: y, behavior: animated ? 'smooth' : 'auto' }),
    scrollToEnd: () => host.current?.scrollTo({ top: 1e9, behavior: 'smooth' }),
  }));
  useEffect(() => {
    const el = host.current;
    if (!onLayout || !el) return undefined;
    const report = () => onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: el.clientWidth, height: el.clientHeight } } });
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [onLayout]);
  const outer = toCss(flattenStyle(style));
  const inner = toCss(flattenStyle(contentContainerStyle));
  if (horizontal) {
    return (
      <div className="rn-v rn-hscroll" style={outer}>
        <div className="rn-v" style={{ flexDirection: 'row', ...inner }}>{children}</div>
      </div>
    );
  }
  return (
    <div ref={host} className="rn-v rn-scroll" style={outer}>
      <div className="rn-v" style={inner}>{children}</div>
    </div>
  );
});

function renderSlot(slot: unknown): ReactNode {
  if (slot === null || slot === undefined || slot === false) return null;
  if (isValidElement(slot)) return slot;
  if (typeof slot === 'function') {
    const Component = slot as () => ReactNode;
    return <Component />;
  }
  return slot as ReactNode;
}

interface FlatListProps<T> {
  data?: readonly T[] | null;
  renderItem: (info: { item: T; index: number }) => ReactNode;
  keyExtractor?: (item: T, index: number) => string;
  ListHeaderComponent?: unknown;
  ListEmptyComponent?: unknown;
  ListFooterComponent?: unknown;
  ItemSeparatorComponent?: unknown;
  contentContainerStyle?: unknown;
  style?: unknown;
  horizontal?: boolean;
  [key: string]: unknown;
}

function FlatListImpl<T>({ data, renderItem, keyExtractor, ListHeaderComponent, ListEmptyComponent, ListFooterComponent, ItemSeparatorComponent, contentContainerStyle, style, horizontal, inverted }: FlatListProps<T>, ref: unknown) {
  const items = data ?? [];
  const host = useRef<HTMLDivElement | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  useImperativeHandle(ref as never, () => ({ scrollToEnd: () => host.current?.querySelector('.rn-scroll')?.scrollTo({ top: 1e9, behavior: 'smooth' }) }));
  // Inverted (chat) lists: item 0 at the bottom, header below it, footer on top; the view stays
  // pinned to the newest item, like React Native's inverted FlatList.
  useLayoutEffect(() => {
    if (inverted === true && scroller.current !== null) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [inverted, items.length, items[0]]);
  if (inverted === true) {
    return (
      <div ref={host} className="rn-v" style={{ flex: '1 1 0%', minHeight: 0 }}>
        <div ref={scroller} className="rn-scroll" style={{ ...toCss(flattenStyle(style)), height: '100%', overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
          <div className="rn-v" style={{ ...toCss(flattenStyle(contentContainerStyle)), marginTop: 'auto', display: 'flex', flexDirection: 'column-reverse' }}>
            {renderSlot(ListHeaderComponent)}
            {items.map((item, index) => (
              <div key={keyExtractor ? keyExtractor(item, index) : String(index)} className="rn-v">
                {renderItem({ item, index })}
                {index > 0 ? renderSlot(ItemSeparatorComponent) : null}
              </div>
            ))}
            {renderSlot(ListFooterComponent)}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div ref={host} className="rn-v" style={{ flex: '1 1 0%', minHeight: 0 }}>
    <ScrollView style={style} contentContainerStyle={contentContainerStyle} horizontal={horizontal}>
      {renderSlot(ListHeaderComponent)}
      {items.length === 0
        ? renderSlot(ListEmptyComponent)
        : items.map((item, index) => (
            <div key={keyExtractor ? keyExtractor(item, index) : String(index)} className="rn-v">
              {index > 0 ? renderSlot(ItemSeparatorComponent) : null}
              {renderItem({ item, index })}
            </div>
          ))}
      {renderSlot(ListFooterComponent)}
    </ScrollView>
    </div>
  );
}
export const FlatList = forwardRef(FlatListImpl as never) as unknown as <T>(props: FlatListProps<T> & { ref?: unknown }) => ReactNode;

export function TextInput(props: BaseProps & { value?: string; onChangeText?: (t: string) => void; placeholder?: string; keyboardType?: string; accessibilityLabel?: string; editable?: boolean; maxLength?: number; autoFocus?: boolean; onSubmitEditing?: () => void; multiline?: boolean; secureTextEntry?: boolean; onFocus?: () => void; onBlur?: () => void }) {
  const id = useId();
  const { style, value, onChangeText, placeholder, keyboardType, accessibilityLabel, editable, maxLength, autoFocus, onSubmitEditing, multiline, secureTextEntry, onFocus, onBlur } = props;
  const mode = keyboardType === 'decimal-pad' || keyboardType === 'numeric' || keyboardType === 'number-pad' ? 'decimal' : keyboardType === 'email-address' ? 'email' : undefined;
  if (multiline) {
    return (
      <textarea
        className="rn-input"
        style={{ ...toCss(flattenStyle(style)), resize: 'none', minHeight: 70, fontFamily: 'inherit' }}
        value={value ?? ''}
        placeholder={placeholder}
        aria-label={accessibilityLabel ?? placeholder}
        maxLength={maxLength}
        onFocus={() => onFocus?.()}
        onBlur={() => onBlur?.()}
        onChange={(e) => onChangeText?.(e.target.value)}
      />
    );
  }
  return (
    <input
      type={secureTextEntry ? 'password' : 'text'}
      onFocus={() => onFocus?.()}
      onBlur={() => onBlur?.()}
      id={`rn-input-${id.replace(/:/g, '')}`}
      className="rn-input"
      style={toCss(flattenStyle(style))}
      value={value ?? ''}
      placeholder={placeholder}
      inputMode={mode}
      aria-label={accessibilityLabel ?? placeholder}
      autoComplete="off"
      readOnly={editable === false}
      maxLength={maxLength}
      autoFocus={autoFocus}
      onKeyDown={(e) => { if (e.key === 'Enter') onSubmitEditing?.(); }}
      onChange={(e) => onChangeText?.(e.target.value)}
    />
  );
}

export function Switch({ value, onValueChange, disabled, trackColor, thumbColor, accessibilityLabel }: { value?: boolean; onValueChange?: (v: boolean) => void; disabled?: boolean; trackColor?: { false?: string; true?: string }; thumbColor?: string; accessibilityLabel?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(value)}
      aria-label={accessibilityLabel}
      disabled={disabled}
      className={value ? 'rn-switch on' : 'rn-switch'}
      style={{ background: value ? trackColor?.true ?? '#4fd1c5' : trackColor?.false ?? '#263241' }}
      onClick={() => onValueChange?.(!value)}
    >
      <span style={{ background: thumbColor ?? '#e8eef5' }} />
    </button>
  );
}

export function ActivityIndicator({ color, size }: { color?: string; size?: string | number }) {
  const d = size === 'large' ? 32 : typeof size === 'number' ? size : 20;
  return <span className="rn-spin" style={{ borderTopColor: color ?? 'currentColor', width: d, height: d }} aria-label="Загрузка" />;
}

export function Image({ source, style, onError }: { source?: { uri?: string } | number; style?: unknown; onError?: () => void }) {
  const uri = typeof source === 'object' ? source?.uri : undefined;
  return <img alt="" src={uri} style={{ ...toCss(flattenStyle(style)), objectFit: 'cover' }} onError={() => onError?.()} />;
}

export function KeyboardAvoidingView({ style, children }: BaseProps) {
  return <View style={style}>{children}</View>;
}

export function Modal({ visible, children, onRequestClose }: { visible?: boolean; children?: ReactNode; transparent?: boolean; animationType?: string; onRequestClose?: () => void }) {
  const [host, setHost] = useState<Element | null>(null);
  useEffect(() => setHost(document.getElementById('phone-overlay')), []);
  useEffect(() => {
    if (!visible) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onRequestClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible, onRequestClose]);
  if (!visible || host === null) return null;
  return ReactDOM.createPortal(<div className="rn-v rn-modal">{children}</div>, host);
}

class AnimatedValue {
  value: number;
  readonly listeners = new Set<(v: number) => void>();
  constructor(value: number) {
    this.value = value;
  }
  setValue(value: number): void {
    this.value = value;
    for (const l of this.listeners) l(value);
  }
}
type Anim = { start(cb?: () => void): void; stop(): void };
function AnimatedView({ style, children, ...rest }: BaseProps) {
  const flat = flattenStyle(style);
  const [, force] = useState(0);
  const value = flat.opacity instanceof AnimatedValue ? flat.opacity : null;
  useEffect(() => {
    if (value === null) return undefined;
    const l = () => force((n) => n + 1);
    value.listeners.add(l);
    return () => {
      value.listeners.delete(l);
    };
  }, [value]);
  // transform: [{ scale: Animated.Value }] (pressed buttons) is resolved to a plain number.
  const transform = Array.isArray(flat.transform)
    ? (flat.transform as Array<Record<string, unknown>>).map((t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v instanceof AnimatedValue ? v.value : v])))
    : flat.transform;
  const resolved = { ...flat, opacity: value === null ? flat.opacity : value.value, ...(transform !== undefined ? { transform } : {}) };
  return <View style={[resolved, { transition: 'opacity 600ms ease-in-out' }]} {...rest}>{children}</View>;
}
export const Animated = {
  Value: AnimatedValue,
  View: AnimatedView,
  timing(value: AnimatedValue, config: { toValue: number; duration: number }): Anim {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return {
      start(cb) {
        value.setValue(config.toValue);
        timer = setTimeout(() => cb?.(), config.duration);
      },
      stop() {
        clearTimeout(timer);
      },
    };
  },
  spring(value: AnimatedValue, config: { toValue: number }): Anim {
    return {
      start(cb) {
        value.setValue(config.toValue);
        cb?.();
      },
      stop() {},
    };
  },
  delay(duration: number): Anim {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return {
      start(cb) {
        timer = setTimeout(() => cb?.(), duration);
      },
      stop() {
        clearTimeout(timer);
      },
    };
  },
  sequence(list: Anim[]): Anim {
    let stopped = false;
    let current: Anim | undefined;
    return {
      start(cb) {
        stopped = false;
        const run = (i: number) => {
          if (stopped) return;
          const next = list[i];
          if (next === undefined) return cb?.();
          current = next;
          next.start(() => run(i + 1));
        };
        run(0);
      },
      stop() {
        stopped = true;
        current?.stop();
      },
    };
  },
  loop(animation: Anim): Anim {
    let stopped = false;
    return {
      start() {
        stopped = false;
        const again = () => {
          if (!stopped) animation.start(again);
        };
        again();
      },
      stop() {
        stopped = true;
        animation.stop();
      },
    };
  },
};

export function RefreshControl() {
  return null;
}

export function StatusBar() {
  return null;
}
StatusBar.currentHeight = 0;

export const StyleSheet = {
  create<T>(styles: T): T { return styles; },
  hairlineWidth: 1,
  absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
  absoluteFillObject: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
  flatten: flattenStyle,
};

export const Platform = { OS: 'web', select<T>(o: Record<string, T>): T | undefined { return o.web ?? o.default; } };

export const Alert = {
  alert(title: string, message?: string, buttons?: AlertButton[]) {
    alerts.emit({ title, message, buttons: buttons && buttons.length > 0 ? buttons : [{ text: 'OK' }] });
  },
};

export const AppState = {
  currentState: 'active',
  addEventListener: () => ({ remove() {} }),
};

export const AccessibilityInfo = {
  isReduceMotionEnabled: async () => false,
  addEventListener: () => ({ remove() {} }),
};
export const Keyboard = { addListener: () => ({ remove() {} }), dismiss() {} };
export const Linking = { openSettings: async () => {}, openURL: async () => {} };

export function useColorScheme(): 'dark' {
  return 'dark';
}

/** The "window" of the app is the phone frame, not the browser window. */
function frame() {
  const el = document.querySelector('.phone');
  return { width: el?.clientWidth ?? 390, height: el?.clientHeight ?? 780, scale: 2, fontScale: 1 };
}

export function useWindowDimensions() {
  const [size, setSize] = useState(frame);
  useEffect(() => {
    const el = document.querySelector('.phone');
    if (!el) return undefined;
    const observer = new ResizeObserver(() => setSize(frame()));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return size;
}

export const Dimensions = { get: frame, addEventListener: () => ({ remove() {} }) };

/** Gestures are not emulated; the chart shows without the drag tooltip. */
export const PanResponder = { create: () => ({ panHandlers: {} }) };

export type StyleProp<T> = T | unknown;
export type ViewStyle = Style;
export type TextStyle = Style;
void Children;

/** Share (Phase 11 journal export): the preview never runs the native branch; kept for imports. */
export const Share = {
  sharedAction: 'sharedAction',
  dismissedAction: 'dismissedAction',
  async share(content: { message: string; title?: string }): Promise<{ action: string }> {
    const nav = (globalThis as { navigator?: { share?: (d: { text: string; title?: string }) => Promise<void> } }).navigator;
    if (nav?.share) await nav.share({ text: content.message, title: content.title });
    return { action: 'sharedAction' };
  },
};
