import type { CurrencyKind } from '../types/converter';
import type { Decimal } from './decimal';
import { isZero, magnitude, roundToPlaces, toPlainString, unitAtPlace } from './decimal';

export interface NumberStyle {
  group: string;
  decimal: string;
}

/** Русский формат: «1 234 567,89» (неразрывный пробел, запятая). */
export const RU_NUMBER_STYLE: NumberStyle = { group: ' ', decimal: ',' };

const MAX_PLACES = 18;

/** Расставляет разделители в строке вида "1234567.89". */
export function applySeparators(plain: string, style: NumberStyle = RU_NUMBER_STYLE): string {
  const dot = plain.indexOf('.');
  const intPart = dot === -1 ? plain : plain.slice(0, dot);
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, style.group);
  return dot === -1 ? grouped : grouped + style.decimal + plain.slice(dot + 1);
}

function formatWithPlaces(value: Decimal, places: number, minPlaces: number, style: NumberStyle): string {
  const rounded = roundToPlaces(value, places);
  if (isZero(rounded) && !isZero(value)) {
    // Слишком малое значение: не показываем его как «0».
    return `<${applySeparators(toPlainString(unitAtPlace(places), places), style)}`;
  }
  return applySeparators(toPlainString(rounded, minPlaces), style);
}

/**
 * Форматирует сумму результата:
 *  - обычные валюты: 2 знака; значения < 0,01 — не менее 4 значащих цифр;
 *  - монеты ≥ 1000: до 2 знаков; от 1 до 1000: до 6; меньше 1: не менее 8 знаков
 *    и не менее 4 значащих цифр. Хвостовые нули у монет убираются.
 */
export function formatAmount(value: Decimal, kind: CurrencyKind, style: NumberStyle = RU_NUMBER_STYLE): string {
  const mag = magnitude(value);
  let places: number;
  let minPlaces: number;

  if (mag === null) {
    places = kind === 'fiat' ? 2 : 0;
    minPlaces = places;
  } else if (kind === 'fiat') {
    if (mag >= -2) {
      places = 2;
      minPlaces = 2;
    } else {
      places = Math.min(-mag + 3, MAX_PLACES);
      minPlaces = 0;
    }
  } else if (mag >= 3) {
    places = 2;
    minPlaces = 0;
  } else if (mag >= 0) {
    places = 6;
    minPlaces = 0;
  } else {
    places = Math.min(Math.max(8, -mag + 3), MAX_PLACES);
    minPlaces = 0;
  }
  return formatWithPlaces(value, places, minPlaces, style);
}

/** Форматирует курс (≈5 значащих цифр для малых значений, минимум 2 знака). */
export function formatRate(value: Decimal, style: NumberStyle = RU_NUMBER_STYLE): string {
  const mag = magnitude(value);
  let places: number;
  if (mag === null) places = 2;
  else if (mag >= 3) places = 2;
  else if (mag >= 0) places = 4;
  else places = Math.min(-mag + 5, MAX_PLACES);
  return formatWithPlaces(value, places, 2, style);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** ЧЧ:ММ:СС в локальном времени устройства. */
export function formatTime(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Короткая длительность: «45 с», «12 мин», «3 ч». */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} мин`;
  return `${Math.round(minutes / 60)} ч`;
}
