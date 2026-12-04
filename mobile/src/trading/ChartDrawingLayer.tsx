import { useMemo, useRef, useState } from 'react';
import { PanResponder, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import type { ViewStyle } from 'react-native';

import { colors, numeric, radius, spacing, typography } from '../theme';
import type { Anchor, AnchorBounds, Drawing, DrawingColorToken, DrawTool, HitPart, Point, Projection } from './chartDrawings';
import { addDrawing, anchorAt, DEFAULT_DRAWING_COLOR, DRAWING_COLOR_TOKENS, drawingShapes, dragDrawing, hitTest, makeLevel, makeTrend, MIN_TREND_LENGTH, MAX_DRAWINGS_PER_PAIR } from './chartDrawings';

/** off = ordinary chart gestures (scroll / zoom / crosshair); the other modes own the touch on the chart. */
export type DrawMode = 'off' | 'select' | DrawTool;

type Draft = { kind: 'trend'; a: Anchor; b: Anchor } | { kind: 'level'; p: number };

interface LayerProps {
  proj: Projection | null;
  bounds: AnchorBounds | null;
  drawings: readonly Drawing[];
  mode: DrawMode;
  selectedId: string | null;
  axisWidth: number;
  format: (price: number) => string;
  onDrawingsChange: (list: Drawing[]) => void;
  onSelect: (id: string | null) => void;
  /** After a drawing is placed the tool switches back to selection. */
  onModeChange: (mode: DrawMode) => void;
  onLimit: () => void;
}

const WEB_NO_TOUCH_ACTION = (Platform.OS === 'web' ? { touchAction: 'none', cursor: 'crosshair' } : {}) as unknown as ViewStyle;

function Seg({ x1, y1, x2, y2, color, width = 1.5, dashed = false, opacity = 1 }: { x1: number; y1: number; x2: number; y2: number; color: string; width?: number; dashed?: boolean; opacity?: number }) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  if (dashed) {
    return <View pointerEvents="none" style={[styles.abs, { left: (x1 + x2) / 2 - length / 2, top: (y1 + y2) / 2, width: length, height: 0, borderTopWidth: width, borderColor: color, borderStyle: 'dashed', opacity, transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }] }]} />;
  }
  return <View pointerEvents="none" style={[styles.abs, { left: (x1 + x2) / 2 - length / 2, top: (y1 + y2) / 2 - width / 2, width: length, height: width, backgroundColor: color, opacity, transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }] }]} />;
}

/** Paints the drawings of the current pair over the candles and, in a drawing mode, owns the touch. */
export function ChartDrawingLayer(props: LayerProps) {
  const { proj, drawings, mode, selectedId, axisWidth, format } = props;
  const [draft, setDraft] = useState<Draft | null>(null);
  const live = useRef(props);
  const lastDelta = useRef({ dx: 0, dy: 0 });
  live.current = props;
  const drag = useRef<{ kind: 'new'; start: Point } | { kind: 'move'; start: Point; original: Drawing; part: HitPart; from: Anchor } | null>(null);

  const responder = useMemo(() => {
    const point = (event: { nativeEvent: { locationX: number; locationY: number } }): Point => ({ x: event.nativeEvent.locationX, y: event.nativeEvent.locationY });
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      // In a drawing mode the chart owns the gesture: the page must not scroll under a drag.
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => {
        const { proj: p, bounds, mode: m, drawings: list } = live.current;
        if (p === null || bounds === null) return;
        const start = point(event);
        lastDelta.current = { dx: 0, dy: 0 };
        if (m === 'select') {
          const hit = hitTest(list, p, start);
          live.current.onSelect(hit?.id ?? null);
          const original = hit === null ? undefined : list.find((d) => d.id === hit.id);
          drag.current = original === undefined || hit === null ? null : { kind: 'move', start, original, part: hit.part, from: anchorAt(p, start, bounds) };
        } else if (m === 'trend') {
          const a = anchorAt(p, start, bounds);
          drag.current = { kind: 'new', start };
          setDraft({ kind: 'trend', a, b: a });
        } else if (m === 'level') {
          drag.current = { kind: 'new', start };
          setDraft({ kind: 'level', p: anchorAt(p, start, bounds).p });
        }
      },
      onPanResponderMove: (_event, g) => {
        const { proj: p, bounds, mode: m, drawings: list } = live.current;
        const d = drag.current;
        if (p === null || bounds === null || d === null) return;
        lastDelta.current = { dx: g.dx, dy: g.dy };
        const here = { x: d.start.x + g.dx, y: d.start.y + g.dy };
        if (d.kind === 'move') {
          const next = dragDrawing(d.original, d.part, d.from, anchorAt(p, here, bounds), bounds);
          live.current.onDrawingsChange(list.map((x) => (x.id === next.id ? next : x)));
        } else if (m === 'trend') {
          setDraft((prev) => (prev !== null && prev.kind === 'trend' ? { ...prev, b: anchorAt(p, here, bounds) } : prev));
        } else if (m === 'level') {
          setDraft({ kind: 'level', p: anchorAt(p, here, bounds).p });
        }
      },
      onPanResponderRelease: () => {
        const g = lastDelta.current;
        const { proj: p, drawings: list } = live.current;
        const d = drag.current;
        drag.current = null;
        setDraft((current) => {
          if (current !== null && p !== null && d !== null && d.kind === 'new') {
            const length = Math.hypot(g.dx, g.dy);
            const made = current.kind === 'level' ? makeLevel(current.p, DEFAULT_DRAWING_COLOR) : length >= MIN_TREND_LENGTH ? makeTrend(current.a, current.b, DEFAULT_DRAWING_COLOR) : null;
            if (made !== null) {
              const result = addDrawing(list, made);
              if (result.added) {
                live.current.onDrawingsChange(result.list);
                live.current.onSelect(made.id);
                live.current.onModeChange('select');
              } else live.current.onLimit();
            }
          }
          return null;
        });
      },
      onPanResponderTerminate: () => {
        drag.current = null;
        setDraft(null);
      },
    });
  }, []);

  const shapes = drawingShapes(drawings, proj);
  const color = (token: DrawingColorToken) => colors[token];
  return (
    <>
      <View style={StyleSheet.absoluteFill} pointerEvents="none">
        {shapes.map((s) => {
          const selected = s.id === selectedId;
          const c = color(s.color);
          return (
            <View key={s.id} style={StyleSheet.absoluteFill} pointerEvents="none">
              {s.segment !== null ? <Seg {...s.segment} color={c} width={selected ? 2.5 : 1.5} dashed={s.kind === 'level'} /> : null}
              {selected ? s.handles.map((h, i) => <View key={i} style={[styles.handle, { left: h.x - 7, top: h.y - 7, borderColor: c }]} />) : null}
              {s.label !== null ? (
                <View style={[styles.labelRow, { top: s.label.y }]}>
                  <View style={{ width: Math.max(0, (proj?.plotWidth ?? 0)) }} />
                  <View style={[styles.levelTag, { width: axisWidth, backgroundColor: c }]}>
                    <Text style={[styles.levelText, numeric]} numberOfLines={1}>
                      {format(s.label.price)}
                    </Text>
                  </View>
                </View>
              ) : null}
            </View>
          );
        })}
        {draft !== null && proj !== null ? (
          draft.kind === 'trend' ? (
            <Seg x1={proj.timeToX(draft.a.t)} y1={proj.priceToY(draft.a.p)} x2={proj.timeToX(draft.b.t)} y2={proj.priceToY(draft.b.p)} color={colors.accent} opacity={0.7} />
          ) : (
            <Seg x1={0} y1={proj.priceToY(draft.p)} x2={proj.plotWidth} y2={proj.priceToY(draft.p)} color={colors.accent} opacity={0.7} dashed />
          )
        ) : null}
      </View>
      {mode !== 'off' && proj !== null ? (
        <View
          testID="chart-draw-overlay"
          style={[StyleSheet.absoluteFill, WEB_NO_TOUCH_ACTION]}
          accessibilityLabel={mode === 'select' ? 'Режим рисования: выберите линию, чтобы двигать или удалить' : mode === 'trend' ? 'Линия тренда: проведите от первой точки ко второй' : 'Уровень: коснитесь цены на графике'}
          {...responder.panHandlers}
        />
      ) : null}
    </>
  );
}

interface BarProps {
  mode: DrawMode;
  onMode: (mode: DrawMode) => void;
  selected: Drawing | null;
  count: number;
  note: string | null;
  onDelete: () => void;
  onClear: () => void;
  onColor: (color: DrawingColorToken) => void;
}

function BarButton({ label, hint, onPress, active = false, disabled = false }: { label: string; hint: string; onPress: () => void; active?: boolean; disabled?: boolean }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint={hint} accessibilityState={{ selected: active, disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [styles.btn, active && styles.btnActive, disabled && styles.btnDisabled, pressed && styles.btnPressed]}>
      <Text style={[typography.bodyStrong, { color: active ? colors.textOnAccent : colors.textPrimary }]}>{label}</Text>
    </Pressable>
  );
}

/** Toolbar of the drawing tools; every control is at least 44 pt. */
export function DrawingToolbar({ mode, onMode, selected, count, note, onDelete, onClear, onColor }: BarProps) {
  const [confirmClear, setConfirmClear] = useState(false);
  return (
    <View style={styles.bar} accessibilityLabel="Инструменты рисования">
      <BarButton label="Линия тренда" hint="Добавить линию тренда: проведите по графику" active={mode === 'trend'} onPress={() => onMode(mode === 'trend' ? 'select' : 'trend')} />
      <BarButton label="Уровень" hint="Добавить горизонтальный уровень: коснитесь графика" active={mode === 'level'} onPress={() => onMode(mode === 'level' ? 'select' : 'level')} />
      <BarButton label="Выбор" hint="Выбрать и двигать рисунки" active={mode === 'select'} onPress={() => onMode('select')} />
      <BarButton label="Удалить" hint="Удалить выбранный рисунок" disabled={selected === null} onPress={onDelete} />
      {!confirmClear ? (
        <BarButton label="Очистить всё" hint="Открыть подтверждение удаления всех рисунков этой пары" disabled={count === 0} onPress={() => setConfirmClear(true)} />
      ) : (
        <View style={styles.confirmClear}>
          <Text style={styles.note} accessibilityLiveRegion="polite">Удалить все рисунки этой пары?</Text>
          <BarButton label="Подтвердить очистку" hint="Рисунки будут удалены без возможности восстановления" disabled={count === 0} onPress={() => {
            setConfirmClear(false);
            if (count > 0) onClear();
          }} />
          <BarButton label="Отмена" hint="Оставить все рисунки" onPress={() => setConfirmClear(false)} />
        </View>
      )}
      <BarButton label="Готово" hint="Выйти из режима рисования" onPress={() => onMode('off')} />
      {selected !== null ? (
        <View style={styles.swatches} accessibilityLabel="Цвет рисунка">
          {DRAWING_COLOR_TOKENS.map((token) => (
            <Pressable key={token} accessibilityRole="button" accessibilityLabel={`Цвет ${token}`} accessibilityState={{ selected: selected.color === token }} onPress={() => onColor(token)} style={styles.swatchHit}>
              <View style={[styles.swatch, { backgroundColor: colors[token] }, selected.color === token && styles.swatchOn]} />
            </Pressable>
          ))}
        </View>
      ) : null}
      <Text style={[typography.caption, styles.note]}>{note ?? `${count} из ${MAX_DRAWINGS_PER_PAIR} рисунков для этой пары`}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  abs: { position: 'absolute' },
  handle: { position: 'absolute', width: 14, height: 14, borderRadius: 7, borderWidth: 2, backgroundColor: colors.backgroundDeep },
  labelRow: { position: 'absolute', left: 0, right: 0, height: 0, flexDirection: 'row', alignItems: 'center' },
  levelTag: { paddingHorizontal: spacing.xs, paddingVertical: 1, borderRadius: 4 },
  levelText: { fontSize: 11, lineHeight: 14, fontWeight: '700', color: colors.textOnAccent },
  bar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.xs },
  confirmClear: { flexBasis: '100%', flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  btn: { minHeight: 44, minWidth: 44, paddingHorizontal: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  btnActive: { backgroundColor: colors.accent, borderColor: colors.accent },
  btnDisabled: { opacity: 0.4 },
  btnPressed: { backgroundColor: colors.surfaceHigh },
  swatches: { flexDirection: 'row', alignItems: 'center' },
  swatchHit: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  swatch: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: 'transparent' },
  swatchOn: { borderColor: colors.textPrimary },
  note: { color: colors.textSecondary, flexBasis: '100%' },
});
