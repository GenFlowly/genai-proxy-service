import { isApiRequest, TokenCapture } from './tokenCapture';

const API = ['http://localhost:3000'];

function capture() {
  const events = { signedIn: jest.fn(), signedOut: jest.fn() };
  return { events, tokens: new TokenCapture(API, events) };
}

describe('isApiRequest', () => {
  it("is the API's own origin, under /api/", () => {
    expect(isApiRequest('http://localhost:3000/api/v1/profile', API)).toBe(true);
    expect(isApiRequest('http://localhost:3000/chat', API)).toBe(false);
    expect(isApiRequest('https://auth.genflowly.com/api/v1/x', API)).toBe(false);
    expect(isApiRequest('http://localhost:3001/api/v1/x', API)).toBe(false);
    expect(isApiRequest('not a url', API)).toBe(false);
  });
});

describe('TokenCapture', () => {
  it("keeps the bearer token the page sends to our API, and says it's signed in once", () => {
    const { events, tokens } = capture();
    tokens.observeRequest('http://localhost:3000/api/v1/profile', { Authorization: 'Bearer tok-1' });
    expect(tokens.current()).toBe('tok-1');
    tokens.observeRequest('http://localhost:3000/api/v1/agents', { authorization: 'Bearer tok-1' });
    expect(events.signedIn).toHaveBeenCalledTimes(1);
  });

  it('ignores other hosts, other paths, and requests without a bearer token', () => {
    const { events, tokens } = capture();
    tokens.observeRequest('https://cdn.example.com/api/x', { Authorization: 'Bearer stolen' });
    tokens.observeRequest('http://localhost:3000/static/app.js', { Authorization: 'Bearer nope' });
    tokens.observeRequest('http://localhost:3000/api/v1/x', { Authorization: 'Basic abc' });
    tokens.observeRequest('http://localhost:3000/api/v1/x', {});
    expect(tokens.current()).toBeNull();
    expect(events.signedIn).not.toHaveBeenCalled();
  });

  it('a newer token replaces the older one without signing in again', () => {
    const { events, tokens } = capture();
    tokens.observeRequest('http://localhost:3000/api/v1/a', { Authorization: 'Bearer old' });
    tokens.observeRequest('http://localhost:3000/api/v1/b', { Authorization: 'Bearer new' });
    expect(tokens.current()).toBe('new');
    expect(events.signedIn).toHaveBeenCalledTimes(1);
  });

  it("our API's 401 signs out; other 401s and other statuses don't", () => {
    const { events, tokens } = capture();
    tokens.observeRequest('http://localhost:3000/api/v1/a', { Authorization: 'Bearer tok' });
    tokens.observeResponse('https://other.example.com/api/x', 401);
    tokens.observeResponse('http://localhost:3000/api/v1/a', 500);
    expect(tokens.current()).toBe('tok');
    tokens.observeResponse('http://localhost:3000/api/v1/a', 401);
    expect(tokens.current()).toBeNull();
    expect(events.signedOut).toHaveBeenCalledTimes(1);
    tokens.signOut();
    expect(events.signedOut).toHaveBeenCalledTimes(1);
  });
});
