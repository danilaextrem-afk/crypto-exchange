import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { D } from './helpers.ts';

describe('Decimal', () => {
  it('parses plain decimals and normalises them', () => {
    assert.equal(D('16493.50').toString(), '16493.5');
    assert.equal(D('0.000100').toString(), '0.0001');
    assert.equal(D('-0.0').toString(), '0');
    assert.equal(D('007').toString(), '7');
  });

  it('rejects anything that is not plain decimal notation', () => {
    for (const bad of ['', ' 1', '1 ', '1e5', '+1', '1.', '.5', 'NaN', 'Infinity', '1,5', '0x10', '--1', '1.2.3']) {
      assert.equal(Decimal.tryParse(bad), null, `should reject ${JSON.stringify(bad)}`);
    }
    assert.equal(Decimal.tryParse(5), null);
    assert.equal(Decimal.tryParse('1'.repeat(60)), null);
    assert.equal(Decimal.tryParse(`0.${'1'.repeat(30)}`), null);
  });

  it('does exact arithmetic where floats fail', () => {
    assert.equal(D('0.1').add(D('0.2')).toString(), '0.3');
    assert.equal(D('0.3').sub(D('0.1')).toString(), '0.2');
    assert.equal(D('1.1').mul(D('1.1')).toString(), '1.21');
    assert.equal(D('100').percentOf(D('0.1')).toString(), '0.1');
  });

  it('divides with explicit rounding', () => {
    assert.equal(D('1').div(D('3'), 4, 'floor').toString(), '0.3333');
    assert.equal(D('1').div(D('3'), 4, 'ceil').toString(), '0.3334');
    assert.equal(D('2').div(D('3'), 4, 'half-up').toString(), '0.6667');
    assert.equal(D('-1').div(D('3'), 2, 'floor').toString(), '-0.34');
    assert.equal(D('-1').div(D('3'), 2, 'ceil').toString(), '-0.33');
    assert.throws(() => D('1').div(Decimal.ZERO, 2, 'floor'), RangeError);
  });

  it('rounds to scale and to a step (tick size)', () => {
    assert.equal(D('1.2345').roundToScale(2, 'floor').toString(), '1.23');
    assert.equal(D('1.2345').roundToScale(2, 'ceil').toString(), '1.24');
    assert.equal(D('1.235').roundToScale(2, 'half-up').toString(), '1.24');
    assert.equal(D('60012.349').roundToStep(D('0.01'), 'floor').toString(), '60012.34');
    assert.equal(D('60012.341').roundToStep(D('0.01'), 'ceil').toString(), '60012.35');
    assert.equal(D('60012.34').roundToStep(D('0.01'), 'ceil').toString(), '60012.34');
    assert.equal(D('7').roundToStep(D('5'), 'floor').toString(), '5');
    assert.throws(() => D('1').roundToStep(Decimal.ZERO, 'floor'), RangeError);
  });

  it('checks multiples of a step', () => {
    assert.equal(D('0.000123').isMultipleOf(D('0.000001')), true);
    assert.equal(D('0.0000015').isMultipleOf(D('0.000001')), false);
  });

  it('compares and orders values with different scales', () => {
    assert.equal(D('1.10').cmp(D('1.1')), 0);
    assert.equal(D('2').gt(D('1.999999')), true);
    assert.equal(D('-1').lt(D('0')), true);
    assert.equal(D('0.5').neg().abs().toString(), '0.5');
  });

  it('formats with fixed decimals', () => {
    assert.equal(D('1.5').toFixed(4), '1.5000');
    assert.equal(D('1').toFixed(2), '1.00');
    assert.equal(D('1.23456').toFixed(2), '1.23');
    assert.equal(D('1.239').toFixed(2, 'floor'), '1.23');
    assert.equal(D('12').toFixed(0), '12');
  });

  it('serialises to a string in JSON', () => {
    assert.equal(JSON.stringify({ v: D('1.50') }), '{"v":"1.5"}');
  });
});
