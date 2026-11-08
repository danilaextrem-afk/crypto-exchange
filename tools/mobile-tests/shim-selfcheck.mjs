describe('shim must FAIL each of these', () => {
  it('toBe', () => expect(1).toBe(2));
  it('toBe uses Object.is', () => expect({}).toBe({}));
  it('toBeNull', () => expect(undefined).toBeNull());
  it('toEqual nested', () => expect({ a: [1, { b: 2 }] }).toEqual({ a: [1, { b: 3 }] }));
  it('toEqual extra key', () => expect({ a: 1, b: 2 }).toEqual({ a: 1 }));
  it('toContain', () => expect(['x']).toContain('y'));
  it('toHaveLength', () => expect([1, 2]).toHaveLength(3));
  it('toThrow when nothing thrown', () => expect(() => 1).toThrow());
  it('rejects when resolved', async () => { await expect(Promise.resolve(1)).rejects.toMatchObject({}); });
  it('rejects with other shape', async () => { await expect(Promise.reject({ kind: 'a' })).rejects.toMatchObject({ kind: 'b' }); });
});
describe('shim must PASS these', () => {
  it('toEqual ignores undefined props', () => expect({ a: 1, b: undefined }).toEqual({ a: 1 }));
  it('rejects subset', async () => { await expect(Promise.reject({ kind: 'a', extra: 1 })).rejects.toMatchObject({ kind: 'a' }); });
});
