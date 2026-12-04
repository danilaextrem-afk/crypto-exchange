import { Decimal } from '../common/decimal.ts';

export const SPOT_FEE_ACCOUNT = '@fees';
const MAKER_PERCENT = Decimal.parse('0.1');
const TAKER_PERCENT = Decimal.parse('0.2');
export const SPOT_FEE_SCHEDULE = Object.freeze({
  makerFeePercent: MAKER_PERCENT.toString(), takerFeePercent: TAKER_PERCENT.toString(),
});

/** Sandbox fees are taken from the received asset. Round down per fill to eight decimal places. */
export function spotFee(received: Decimal, role: 'maker' | 'taker'): Decimal {
  return received.percentOf(role === 'maker' ? MAKER_PERCENT : TAKER_PERCENT).roundToScale(8, 'floor');
}
