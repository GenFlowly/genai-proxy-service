import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { newToken } from '../../src/engine/auth';
import { authedServer, closeServer, engineRequest, listenOn, openRequest } from '../../src/engine/unixHttp';

/**
 * A kept connection the sidecar has just closed fails only once a request is written to it (EPIPE): a change on it is lost
 * or, retried, sent twice. So every request that changes something goes on a connection of its own, whoever sends it.
 */
describe('the connections requests to the sidecar go on', () => {
  let dir: string;
  let socket: string;
  let server: http.Server;
  let connections: number;
  const token = newToken();

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unix-http-'));
    socket = path.join(dir, 'api.sock');
    connections = 0;
    server = authedServer({ token, onRequest: (req, res) => { req.resume(); req.on('end', () => res.writeHead(200).end('{}')); } });
    server.on('connection', () => { connections++; });
    await listenOn(server, socket);
  });

  afterEach(async () => {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a read may take a kept connection', async () => {
    await engineRequest(socket, token, { method: 'GET', path: '/a' });
    await engineRequest(socket, token, { method: 'GET', path: '/b' });
    expect(connections).toBe(1);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('a %s never takes a kept connection, as engineRequest or openRequest sends it', async (method) => {
    await engineRequest(socket, token, { method: 'GET', path: '/a' });
    await engineRequest(socket, token, { method, path: '/b', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(connections).toBe(2);
    await new Promise<void>((resolve, reject) => {
      const request = openRequest(socket, token, { method, path: '/c', headers: { 'content-length': '2' } }, (res) => { res.resume(); res.on('end', resolve); });
      request.on('error', reject);
      request.end('{}');
    });
    expect(connections).toBe(3);
  });
});
