import { ApiReply, Unreachable, UpdateRequiredError } from './api';
import { BACKOFF_MS, HEARTBEAT_MS, JOB_HEARTBEAT_MS, Runner, RunnerState, stateLabel, UPDATE_RECHECK_MS } from './runner';

const OK: ApiReply = { status: 200, body: {} };
const ADAPTERS = [{ id: 'claude-code', installed: true, version: '2.1.309', signedIn: true }];

function setup(holding?: () => string | null) {
  const api = { register: jest.fn(async (): Promise<ApiReply> => OK), heartbeat: jest.fn(async (): Promise<ApiReply> => OK) };
  const log = jest.fn();
  const onStopJobs = jest.fn();
  const runner = new Runner({ api, runnerId: 'r-1', deviceName: 'Mac', appVersion: '0.1.0', adapters: async () => ADAPTERS, log, onStopJobs, holding });
  const states: RunnerState['kind'][] = [];
  runner.onState((state) => states.push(state.kind));
  return { api, log, runner, states, onStopJobs };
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

  it('says in each heartbeat which job it holds, none included', async () => {
    let held: string | null = null;
    const { api, runner } = setup(() => held);
    runner.signIn();
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(api.heartbeat).toHaveBeenLastCalledWith('r-1', { adapters: ADAPTERS, jobId: null });
    held = 'job_1';
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(api.heartbeat).toHaveBeenLastCalledWith('r-1', { adapters: ADAPTERS, jobId: 'job_1' });
    runner.signOut();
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

  it('while a job runs: shows it, beats every second and passes on the jobs the server stopped', async () => {
    const { api, runner, states, onStopJobs } = setup();
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    runner.setJob({ step: 'Fix the build', agent: 'Claude Code' });
    expect(runner.state).toEqual({ kind: 'running', step: 'Fix the build', agent: 'Claude Code' });
    await jest.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS * 3);
    expect(api.heartbeat).toHaveBeenCalledTimes(3);
    api.heartbeat.mockResolvedValueOnce({ status: 200, body: { stopJobIds: ['job_1'] } });
    await jest.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS);
    expect(onStopJobs).toHaveBeenCalledWith(['job_1']);
    runner.setJob(null);
    expect(runner.state.kind).toBe('connected');
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS - 1);
    expect(api.heartbeat).toHaveBeenCalledTimes(4);
    await jest.advanceTimersByTimeAsync(1);
    expect(api.heartbeat).toHaveBeenCalledTimes(5);
    expect(states).toEqual(['connecting', 'connected', 'running', 'connected']);
  });

  it('a job that starts during a heartbeat keeps a single heartbeat going', async () => {
    const { api, runner } = setup();
    let answer: (reply: ApiReply) => void = () => undefined;
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    api.heartbeat.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
    runner.setJob({ step: 'Fix', agent: 'Claude Code' });
    answer(OK);
    await jest.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS * 5);
    expect(api.heartbeat).toHaveBeenCalledTimes(6);
  });

  it('offline during a job, then back: the job shows again', async () => {
    const { api, runner } = setup();
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    runner.setJob({ step: 'Fix', agent: 'Claude Code' });
    api.heartbeat.mockRejectedValueOnce(new Unreachable('down'));
    await jest.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS);
    expect(runner.state.kind).toBe('offline');
    await jest.advanceTimersByTimeAsync(BACKOFF_MS[0]);
    expect(runner.state).toEqual({ kind: 'running', step: 'Fix', agent: 'Claude Code' });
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

  it('signing out while signed out does nothing: no state, no log line', async () => {
    const { log, runner, states } = setup();
    runner.signOut();
    expect(runner.state.kind).toBe('signed-out');
    expect(states).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    runner.signOut();
    runner.signOut();
    expect(log.mock.calls.filter(([event]) => event === 'signed out')).toHaveLength(1);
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

  it("the server's 426 for this version stops it, still signed in: no heartbeats, no jobs, and a new try each hour", async () => {
    const { api, runner, states, log } = setup();
    api.register.mockRejectedValueOnce(new UpdateRequiredError('0.2.0', '0.2.1'));
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    expect(runner.state).toEqual({ kind: 'update-required', minimumVersion: '0.2.0' });
    expect(stateLabel(runner.state)).toBe('Update required');
    expect(log).toHaveBeenCalledWith('update required', { minimumVersion: '0.2.0' });
    expect(log).not.toHaveBeenCalledWith('signed out');
    // The page's calls go on; signing in again changes nothing.
    runner.signIn();
    await jest.advanceTimersByTimeAsync(UPDATE_RECHECK_MS - 1);
    expect(api.register).toHaveBeenCalledTimes(1);
    expect(api.heartbeat).not.toHaveBeenCalled();
    // Still refused an hour later: it stays as it is, with no "Connecting…" between.
    api.register.mockRejectedValueOnce(new UpdateRequiredError('0.2.0', null));
    await jest.advanceTimersByTimeAsync(1);
    expect(api.register).toHaveBeenCalledTimes(2);
    expect(runner.state.kind).toBe('update-required');
    // The minimum was lowered: connected again, with the token it kept.
    await jest.advanceTimersByTimeAsync(UPDATE_RECHECK_MS);
    expect(api.register).toHaveBeenCalledTimes(3);
    expect(runner.state.kind).toBe('connected');
    expect(states).toEqual(['connecting', 'update-required', 'connected']);
  });

  it('a heartbeat the server refuses for this version stops it too', async () => {
    const { api, runner } = setup();
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    api.heartbeat.mockRejectedValueOnce(new UpdateRequiredError('0.3.0', null));
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(runner.state).toEqual({ kind: 'update-required', minimumVersion: '0.3.0' });
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS * 10);
    expect(api.heartbeat).toHaveBeenCalledTimes(1);
  });

  it("another call's 426 stops it the same way; hearing it again keeps the hour's wait", async () => {
    const { api, runner } = setup();
    runner.signIn();
    await jest.advanceTimersByTimeAsync(0);
    runner.updateRequired('0.2.0');
    await jest.advanceTimersByTimeAsync(UPDATE_RECHECK_MS / 2);
    runner.updateRequired('0.2.0');
    expect(api.register).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(UPDATE_RECHECK_MS / 2);
    expect(api.register).toHaveBeenCalledTimes(2);
    expect(runner.state.kind).toBe('connected');
    expect(api.heartbeat).not.toHaveBeenCalled();
  });

  it('a job that starts or ends while refused keeps the state; signing out still signs out', async () => {
    const { runner } = setup();
    runner.updateRequired('0.2.0');
    runner.setJob({ step: 'Fix', agent: 'Claude Code' });
    runner.setJob(null);
    expect(runner.state.kind).toBe('update-required');
    runner.signOut();
    expect(runner.state.kind).toBe('signed-out');
  });
});
