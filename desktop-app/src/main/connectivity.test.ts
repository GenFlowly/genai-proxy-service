import { CONFIRM_MS, Connectivity, ConnectivityDeps, ConnectivityState, OFFLINE_PROBE_MS, ONLINE_PROBE_MS, SUSPECT_MS, WATCH_MS } from './connectivity';

const FEED = 'https://api.example.com/api/v1/desktop/releases';

function harness(overrides: Partial<ConnectivityDeps> = {}) {
  const net = { online: true, feed: true, dns: true };
  const heard: ConnectivityState[] = [];
  const head = jest.fn(async () => {
    if (!net.feed) throw new Error('ECONNREFUSED');
    return {};
  });
  const resolve = jest.fn(async () => {
    if (!net.dns) throw new Error('ENOTFOUND');
    return ['1.2.3.4'];
  });
  const probe = new Connectivity({ probeUrl: FEED, isOnline: () => net.online, head, resolve, ...overrides });
  probe.onChange((state) => heard.push(state));
  return { net, heard, head, resolve, probe };
}

/** Lets the probe's promises settle, then moves the clock. */
async function advance(ms: number): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('Connectivity', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('reaches everything when the feed answers, and asks again only every ONLINE_PROBE_MS', async () => {
    const h = harness();
    h.probe.start();
    await advance(0);
    expect(h.probe.state).toEqual({ internet: true, cloud: true });
    expect(h.head).toHaveBeenCalledWith(FEED, expect.any(Number));
    expect(h.heard).toEqual([]);
    await advance(ONLINE_PROBE_MS - 1);
    expect(h.head).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(h.head).toHaveBeenCalledTimes(2);
    h.probe.stop();
  });

  it('a feed that stops answering, with DNS gone too, is no internet within 5 s; its return is heard within 5 s', async () => {
    const h = harness();
    h.probe.start();
    await advance(0);
    h.net.feed = false;
    h.net.dns = false;
    h.probe.probeNow();
    await advance(CONFIRM_MS);
    await advance(0);
    expect(h.probe.state).toEqual({ internet: false, cloud: false });
    expect(h.heard).toEqual([{ internet: false, cloud: false }]);

    h.net.feed = true;
    h.net.dns = true;
    let waited = 0;
    while (!h.probe.state.internet && waited < 5000) {
      await advance(500);
      waited += 500;
    }
    expect(h.probe.state).toEqual({ internet: true, cloud: true });
    expect(waited).toBeLessThanOrEqual(5000);
    expect(h.heard).toEqual([{ internet: false, cloud: false }, { internet: true, cloud: true }]);
    h.probe.stop();
  });

  it('a call elsewhere that got no answer has the feed asked: a network that is up and reaches nothing shows at once', async () => {
    const h = harness();
    h.probe.start();
    await advance(SUSPECT_MS - 1);
    h.net.feed = false;
    h.net.dns = false;
    h.probe.suspect();
    await advance(0);
    expect(h.head).toHaveBeenCalledTimes(1);
    await advance(1);
    for (let i = 0; i < 5; i++) h.probe.suspect();
    await advance(CONFIRM_MS);
    await advance(0);
    expect(h.probe.state).toEqual({ internet: false, cloud: false });
    expect(h.head).toHaveBeenCalledTimes(3);
    h.probe.suspect();
    await advance(0);
    expect(h.head).toHaveBeenCalledTimes(3);
    h.probe.stop();
  });

  it('one missed answer is asked again before it counts: a lost packet is no outage', async () => {
    const h = harness();
    h.probe.start();
    await advance(0);
    h.head.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    h.probe.probeNow();
    await advance(CONFIRM_MS);
    await advance(0);
    expect(h.heard).toEqual([]);
    h.probe.stop();
  });

  it('the feed silent while its host resolves is our cloud alone out of reach: the internet stays up', async () => {
    const h = harness();
    h.net.feed = false;
    h.probe.start();
    await advance(CONFIRM_MS);
    await advance(0);
    expect(h.probe.state).toEqual({ internet: true, cloud: false });
    expect(h.resolve).toHaveBeenCalledWith('api.example.com', expect.any(Number));
    h.probe.stop();
  });

  it('a call to our cloud: at once yes while it answers and no without internet; with our cloud alone silent, the feed is asked now', async () => {
    const h = harness();
    h.probe.start();
    await advance(0);
    await expect(h.probe.reachesCloud()).resolves.toBe(true);
    expect(h.head).toHaveBeenCalledTimes(1);

    h.net.feed = false;
    h.probe.probeNow();
    await advance(CONFIRM_MS);
    await advance(0);
    expect(h.probe.state).toEqual({ internet: true, cloud: false });
    const asked = h.head.mock.calls.length;
    await expect(Promise.all([h.probe.reachesCloud(), h.probe.reachesCloud()])).resolves.toEqual([false, false]);
    expect(h.head).toHaveBeenCalledTimes(asked + 1);
    h.net.feed = true;
    await expect(h.probe.reachesCloud()).resolves.toBe(true);

    h.net.online = false;
    await advance(WATCH_MS);
    const before = h.head.mock.calls.length;
    await expect(h.probe.reachesCloud()).resolves.toBe(false);
    expect(h.head).toHaveBeenCalledTimes(before);
    h.probe.stop();
  });

  it('a probe target named by its address has no DNS to fall back on: silent is no internet', async () => {
    const h = harness({ probeUrl: 'http://127.0.0.1:1/api/v1/desktop/releases' });
    h.net.feed = false;
    h.probe.start();
    await advance(CONFIRM_MS);
    await advance(0);
    expect(h.probe.state).toEqual({ internet: false, cloud: false });
    expect(h.resolve).not.toHaveBeenCalled();
    h.probe.stop();
  });

  it("the OS's network gone is no internet at the next look, with no request; back, it is asked at once", async () => {
    const h = harness();
    h.probe.start();
    await advance(0);
    const asked = h.head.mock.calls.length;
    h.net.online = false;
    await advance(WATCH_MS);
    expect(h.probe.state).toEqual({ internet: false, cloud: false });
    expect(h.head.mock.calls.length).toBe(asked);
    h.net.online = true;
    await advance(WATCH_MS);
    await advance(0);
    expect(h.probe.state).toEqual({ internet: true, cloud: true });
    h.probe.stop();
  });

  it('while offline it asks again at OFFLINE_PROBE_MS steps, never slower than every 3 s', async () => {
    expect(Math.max(...OFFLINE_PROBE_MS)).toBeLessThanOrEqual(3000);
    const h = harness({ probeUrl: 'http://127.0.0.1:1/x' });
    h.net.feed = false;
    h.probe.start();
    await advance(CONFIRM_MS);
    const before = h.head.mock.calls.length;
    await advance(3000);
    await advance(3000);
    expect(h.head.mock.calls.length).toBeGreaterThan(before);
    h.probe.stop();
    const stopped = h.head.mock.calls.length;
    await advance(10_000);
    expect(h.head.mock.calls.length).toBe(stopped);
  });
});
