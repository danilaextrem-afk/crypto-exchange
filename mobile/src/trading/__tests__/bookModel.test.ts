import { cumulativeShares } from '../bookModel';

describe('order book depth', () => {
  it('bars grow with cumulative volume, on one scale for both sides', () => {
    const r = cumulativeShares([{ size: '1' }, { size: '1' }], [{ size: '2' }, { size: '2' }]);
    expect(r.bids).toEqual([0.25, 0.5]);
    expect(r.asks).toEqual([0.5, 1]);
  });
  it('bad sizes count as zero; an empty book gives no bars', () => {
    expect(cumulativeShares([{ size: 'x' }, { size: '2' }], []).bids).toEqual([0, 1]);
    expect(cumulativeShares([], [])).toEqual({ bids: [], asks: [] });
  });
});
