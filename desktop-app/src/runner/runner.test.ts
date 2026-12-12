import { ApiReply, Unreachable } from './api';
import { BACKOFF_MS, HEARTBEAT_MS, Runner, RunnerState } from './runner';

const OK: ApiReply = { status: 200, body: {} };
const ADAPTERS = [{ id: 'claude-code', installed: true, version: '2.1.309', signedIn: true }];

function setup() {
  const api = { register: jest.fn(async (): Promise<ApiReply> => OK), heartbeat: jest.fn(async (): Promise<ApiReply> => OK) };
  const log = jest.fn();
  const runner = new Runner({ api, runnerId: 'r-1', deviceName: 'Mac', appVersion: '0.1.0', adapters: async () => ADAPTERS, log });
  const states: RunnerState['kind'][] = [];
  runner.onState((state) => states.push(state.kind));
  return { api, log, runner, states };
}

describe('Runner', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('registers once signed in, with the app version and the adapters found, and is connected', async () => {
    const { api, runner, states } = setup();
    expect(runner.state.kind).toBe('signed-out');
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    expect(api.register).toHaveBeenCalledWith('r-1', { deviceName: 'Mac', appVersion: '0.1.0', adapters: ADAPTERS });
    expect(states).toEqual(['connecting', 'connected']);
  });

  it('sends a heartbeat every 15 s with the adapters, and stops on sign-out', async () => {
    const { api, runner } = setup();
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS - 1);
    expect(api.heartbeat).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(api.heartbeat).toHaveBeenCalledTimes(2);
    expect(api.heartbeat).toHaveBeenLastCalledWith('r-1', { adapters: ADAPTERS });
    runner.signOut();
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS * 4);
    expect(api.heartbeat).toHaveBeenCalledTimes(2);
    expect(runner.state.kind).toBe('signed-out');
  });

  it('backs off 1, 2, 4, 8 … up to 60 s while the server is unreachable, and a success resets it', async () => {
    const { api, runner } = setup();
    api.register.mockRejectedValue(new Unreachable('no connection'));
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const state = runner.state as { kind: string; retryInMs: number };
      expect(state.kind).toBe('offline');
      waits.push(state.retryInMs);
      await jest.advanceTimersByTimeAsync(state.retryInMs);
    }
    expect(waits).toEqual([...BACKOFF_MS, 60_000, 60_000]);
    api.register.mockResolvedValue(OK);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(runner.state.kind).toBe('connected');
    api.heartbeat.mockRejectedValueOnce(new Unreachable('no connection'));
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(runner.state).toEqual({ kind: 'offline', retryInMs: 1_000 });
  });

  it('goes signed out → connected → offline → connected without a restart', async () => {
    const { api, runner, states } = setup();
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    api.heartbeat.mockRejectedValueOnce(new Unreachable('no connection'));
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(states).toEqual(['connecting', 'connected', 'offline', 'connecting', 'connected']);
  });

  it("is signed out by our API's 401, on registering or on a heartbeat", async () => {
    const first = setup();
    first.api.register.mockResolvedValueOnce({ status: 401, body: null });
    first.runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    expect(first.runner.state.kind).toBe('signed-out');

    const second = setup();
    second.runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    second.api.heartbeat.mockResolvedValueOnce({ status: 401, body: null });
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(second.runner.state.kind).toBe('signed-out');
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS * 3);
    expect(second.api.heartbeat).toHaveBeenCalledTimes(1);
  });

  it('registers again when the server no longer knows it', async () => {
    const { api, runner } = setup();
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    api.heartbeat.mockResolvedValueOnce({ status: 404, body: { code: 'DESKTOP_RUNNER_NOT_REGISTERED' } });
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(api.register).toHaveBeenCalledTimes(2);
    expect(runner.state.kind).toBe('connected');
  });

  it('a server error is offline too, with backoff', async () => {
    const { api, runner } = setup();
    api.register.mockResolvedValueOnce({ status: 503, body: { code: 'DESKTOP_UNAVAILABLE' } });
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    expect(runner.state).toEqual({ kind: 'offline', retryInMs: 1_000 });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(runner.state.kind).toBe('connected');
  });

  it("signing in again while connected doesn't register twice", async () => {
    const { api, runner } = setup();
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    expect(api.register).toHaveBeenCalledTimes(1);
  });

  it('a reply that arrives after sign-out changes nothing', async () => {
    const { api, runner } = setup();
    let answer: (reply: ApiReply) => void = () => undefined;
    api.register.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    runner.signOut();
    answer(OK);
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS * 2);
    expect(runner.state.kind).toBe('signed-out');
    expect(api.heartbeat).not.toHaveBeenCalled();
  });
});
