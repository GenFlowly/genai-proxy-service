import http from 'http';
import type { AddressInfo } from 'net';

/*
 * The no-internet state (UA-625) in a test: the app's connectivity probe is pointed at a server of
 * the test's own (GENFLOWLY_CONNECTIVITY_PROBE_URL), so blocking that server is the internet going
 * and letting it answer again is the internet back. The Mac's own network is never touched. Shared
 * by the connectivity suite and the live script.
 */

/** The toast the Mac build shows once when the internet goes. */
export const MAC_TOAST = 'No internet. Replies need your model provider; search, memory and notes still work here.';

/** A probe target that answers anything, and can be closed and opened again on the same port. */
export class ProbeTarget {
  private server: http.Server | null = null;
  port = 0;
  hits = 0;

  async open(): Promise<void> {
    this.server = http.createServer((_req, res) => {
      this.hits += 1;
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => this.server!.listen(this.port, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async block(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/api/v1/desktop/releases`;
  }

  /** The app's env that points its probe here and asks every second (a blocked target then stands in for a pulled network). */
  env(): Record<string, string> {
    return { GENFLOWLY_CONNECTIVITY_PROBE_URL: this.url, GENFLOWLY_CONNECTIVITY_ONLINE_MS: '1000' };
  }
}
