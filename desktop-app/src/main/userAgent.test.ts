import { version as VERSION } from '../../package.json';
import { buildUserAgent, desktopMarker, parseMarker } from './userAgent';

const DEFAULT_UA =
  `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Unbiase Code/${VERSION} Chrome/140.0.7339.41 Electron/45.7.0 Safari/537.36`;
const RUNNER = '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

describe('buildUserAgent', () => {
  const ua = buildUserAgent(DEFAULT_UA, { name: 'Unbiase Code', version: VERSION, runnerId: RUNNER });

  it('ends with the marker the server reads', () => {
    expect(ua.endsWith(`GenflowlyDesktop/${VERSION} runner/${RUNNER}`)).toBe(true);
    expect(ua.endsWith(desktopMarker(VERSION, RUNNER))).toBe(true);
  });

  it('drops the Electron and app tokens and keeps Chrome', () => {
    expect(ua).not.toMatch(/Electron\//);
    expect(ua).not.toContain(`Unbiase Code/${VERSION}`);
    expect(ua).toMatch(/Chrome\/140\.0\.7339\.41 Safari\/537\.36 GenflowlyDesktop/);
    expect(ua).not.toMatch(/ {2}/);
  });

  it('drops the app token Electron writes without spaces, as a packaged app has it', () => {
    const packaged = DEFAULT_UA.replace(`Unbiase Code/${VERSION}`, `UnbiaseCode/${VERSION}`);
    const result = buildUserAgent(packaged, { name: 'Unbiase Code', version: VERSION, runnerId: RUNNER });
    expect(result).not.toContain(`UnbiaseCode/${VERSION}`);
    expect(result).toMatch(/\(KHTML, like Gecko\) Chrome\//);
  });

  it('is unchanged in shape when the default agent has no such tokens', () => {
    const plain = buildUserAgent('Mozilla/5.0 Chrome/140 Safari/537.36', { name: 'X', version: '1.2.3', runnerId: RUNNER });
    expect(plain).toBe(`Mozilla/5.0 Chrome/140 Safari/537.36 GenflowlyDesktop/1.2.3 runner/${RUNNER}`);
  });
});

describe('parseMarker', () => {
  it('reads the version and runner id', () => {
    expect(parseMarker(`Mozilla/5.0 GenflowlyDesktop/1.2.3 runner/${RUNNER.toUpperCase()}`)).toEqual({
      version: '1.2.3',
      runnerId: RUNNER,
    });
  });

  it.each([undefined, '', 'Mozilla/5.0 Chrome/140', 'GenflowlyDesktop/1.0 runner/not-a-uuid'])('finds no marker in %p', (ua) => {
    expect(parseMarker(ua)).toBeNull();
  });
});
