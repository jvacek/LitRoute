import { safeNextPath } from '../lib/safeNextPath';

describe('safeNextPath', () => {
  it.each(['/', '/profile/', '/unit/abc-123/?verified=1#map'])(
    'keeps the internal path %j',
    (next) => {
      expect(safeNextPath(next, '/fallback/')).toBe(next);
    },
  );

  it.each([
    null,
    '',
    'profile/',
    'https://evil.example/',
    'javascript:alert(1)',
    '//evil.example/',
    '/\\evil.example/',
    '\\\\evil.example/',
    '/\t/evil.example/',
    '/\n/evil.example/',
    '/.//evil.example/',
    '//',
  ])('falls back for %j', (next) => {
    expect(safeNextPath(next, '/fallback/')).toBe('/fallback/');
  });
});
