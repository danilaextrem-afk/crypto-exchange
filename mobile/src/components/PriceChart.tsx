import { useEffect, useMemo, useRef, useState } from 'react';
import { PanResponder, StyleSheet, Text, View } from 'react-native';

import { colors, radius, spacing, typography } from '../theme';
import type { ChartPeriod, PricePoint } from '../types/market';
import {
  buildChartGeometry,
  createProjector,
  downsample,
  findIndexAtX,
  periodChangePercent,
} from '../utils/chart';
import { formatPrice, formatTooltipDate } from '../utils/format';

interface PriceChartProps {
  points: readonly PricePoint[];
  /** Нужен, чтобы подписать время в подсказке при касании. */
  period: ChartPeriod;
  height?: number;
  /** How a value is shown in the touch tooltip (default: dollar price). */
  formatValue?: (value: number) => string;
  /** What a screen reader says about the chart. */
  accessibilityLabel?: string;
}

const MAX_BUCKETS = 60; // не больше ~120 точек на экране: хватает для формы, не тормозит
const PADDING = 10;
const LINE_THICKNESS = 2;
const DOT_SIZE = 8;
const TOOLTIP_WIDTH = 150;

/**
 * График цены без сторонних библиотек. Линия зелёная, если цена за период выросла, и красная, если упала.
 * Коснитесь графика или ведите по нему пальцем: появится вертикальная линия, цена и время в этой точке.
 * Вертикальная прокрутка экрана работает как обычно. Если точек меньше двух, график не показывается.
 */
export function PriceChart({ points, period, height = 200, formatValue = formatPrice, accessibilityLabel }: PriceChartProps) {
  const [width, setWidth] = useState(0);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const sampled = useMemo(() => downsample(points, MAX_BUCKETS), [points]);
  const geometry = useMemo(
    () => buildChartGeometry(sampled, width, height, PADDING, LINE_THICKNESS),
    [sampled, width, height],
  );
  const projector = useMemo(() => createProjector(points, width, height, PADDING), [points, width, height]);
  const change = periodChangePercent(points);
  const lineColor = change !== null && change < 0 ? colors.negative : colors.positive;

  // Обработчикам жестов нужны свежие точки и ширина, но создавать их заново на каждый кадр не нужно.
  const latest = useRef({ points, width });
  latest.current = { points, width };

  const responder = useMemo(() => {
    const updateFromTouch = (x: number): void => {
      const { points: current, width: currentWidth } = latest.current;
      setActiveIndex(findIndexAtX(current, x, currentWidth, PADDING));
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (event) => updateFromTouch(event.nativeEvent.locationX),
      onPanResponderMove: (event) => updateFromTouch(event.nativeEvent.locationX),
      onPanResponderRelease: () => setActiveIndex(null),
      onPanResponderTerminate: () => setActiveIndex(null),
      // Если пользователь потянул экран вертикально, отдаём жест прокрутке.
      onPanResponderTerminationRequest: () => true,
    });
  }, []);

  // Новый ряд точек (другая монета или период): старую подсказку убираем.
  useEffect(() => {
    setActiveIndex(null);
  }, [points]);

  const activePoint = activeIndex === null ? undefined : points[activeIndex];
  const active =
    activeIndex !== null && activePoint !== undefined && projector !== null
      ? projector(activePoint, activeIndex)
      : null;
  const tooltipLeft =
    active === null ? 0 : Math.min(Math.max(active.x - TOOLTIP_WIDTH / 2, 0), Math.max(width - TOOLTIP_WIDTH, 0));

  return (
    <View
      accessibilityLabel={accessibilityLabel ?? 'График цены за выбранный период. Проведите пальцем, чтобы увидеть цену в точке.'}
      onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}
      style={[styles.container, { height }]}
      {...responder.panHandlers}
    >
      {/* pointerEvents="none": касания принимает только внешний View, поэтому координата касания точная. */}
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <View style={[styles.gridLine, { top: PADDING }]} />
        <View style={[styles.gridLine, { top: height / 2 }]} />
        <View style={[styles.gridLine, { top: height - PADDING }]} />
        {geometry.segments.map((segment, index) => (
          <View
            key={index}
            style={{
              position: 'absolute',
              left: segment.left,
              top: segment.top,
              width: segment.length,
              height: LINE_THICKNESS,
              borderRadius: LINE_THICKNESS / 2,
              backgroundColor: lineColor,
              transform: [{ rotate: `${segment.angleRad}rad` }],
            }}
          />
        ))}
        {geometry.last !== null ? (
          <View
            style={{
              position: 'absolute',
              left: geometry.last.x - DOT_SIZE / 2,
              top: geometry.last.y - DOT_SIZE / 2,
              width: DOT_SIZE,
              height: DOT_SIZE,
              borderRadius: DOT_SIZE / 2,
              backgroundColor: lineColor,
            }}
          />
        ) : null}
        {active !== null && activePoint !== undefined ? (
          <>
            <View style={[styles.cursorLine, { left: active.x }]} />
            <View
              style={{
                position: 'absolute',
                left: active.x - DOT_SIZE,
                top: active.y - DOT_SIZE,
                width: DOT_SIZE * 2,
                height: DOT_SIZE * 2,
                borderRadius: DOT_SIZE,
                backgroundColor: colors.background,
                borderWidth: 3,
                borderColor: lineColor,
              }}
            />
            <View style={[styles.tooltip, { left: tooltipLeft }]}>
              <Text style={[typography.bodyStrong, { color: colors.textPrimary }]}>{formatValue(activePoint.price)}</Text>
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                {formatTooltipDate(activePoint.time, period)}
              </Text>
            </View>
          </>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { borderRadius: radius.sm, overflow: 'hidden' },
  gridLine: { position: 'absolute', left: 0, right: 0, height: 1, backgroundColor: colors.border },
  cursorLine: { position: 'absolute', top: 0, bottom: 0, width: 1, backgroundColor: colors.textSecondary },
  tooltip: {
    position: 'absolute',
    top: 0,
    width: TOOLTIP_WIDTH,
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
});
