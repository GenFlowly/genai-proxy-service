import type { ElectronApplication, Page } from '@playwright/test';
import { expect } from '@playwright/test';
import type { HostUser } from '../../src/facade/types';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import type { FakeServer, RecordedRequest } from '../fake-server/fakeServer';
import { FakeSyncServer, KEY_STATUS_VALID, STORE_API_KEY_PATH } from '../sync/fakeSyncServer';
import { syncStatus } from './webBuild';

/*
 * Our API as a signed-in page and the Mac's sync see it, on the fake server: the sync route and the
 * key routes answered by the fake sync server, and the account's own routes. Shared by the signed-in
 * sync suite and the live script.
 */

/** Settings › Mac app › Account, where Sync now lives. */
export const ACCOUNT_PAGE = `${APP_SCHEME_ORIGIN}/settings/mac-app/account`;

/** Mounts the fake sync server's routes and the account's routes on the fake server, for `user`. */
export function mountApi(server: FakeServer, sync: FakeSyncServer, user: HostUser & { email: string }): void {
  const forward = (request: RecordedRequest) => {
    const answer = sync.respond({ method: request.method, query: new URLSearchParams(request.query), headers: request.headers, body: request.body });
    return answer ? { status: answer.status, json: answer.body } : { status: 500, json: { code: 'LOST' } };
  };
  server.route('GET /api/v1/sync/build', forward);
  server.route('POST /api/v1/sync/build', forward);
  const keyed = (path: string) => (request: RecordedRequest) => {
    const answer = sync.respond({ method: request.method, path, query: new URLSearchParams(request.query), headers: request.headers, body: request.body });
    return answer ? { status: answer.status, json: answer.body } : { status: 500, json: { code: 'LOST' } };
  };
  server.route('GET /api/v1/tool-credentials/sealing-key', keyed('/api/v1/tool-credentials/sealing-key'));
  server.route('POST /api/v1/tool-credentials', keyed('/api/v1/tool-credentials'));
  server.route(`POST ${STORE_API_KEY_PATH}`, keyed(STORE_API_KEY_PATH));
  server.route('GET /api/v1/connectors', () => ({ json: sync.connectorList() }));
  // The account as the cloud knows it: the LLM keys it holds (the ones this Mac sealed up to it) are the page's key statuses.
  server.route('POST /api/v1/onboard', () => ({ json: {
    customerId: user.id, customerName: user.name, onboardingCompleted: true, aiConfigPreferences: {},
    aiVendorAPIKeyStatusList: [...sync.vendorKeys.keys()].map((aiVendor) => ({ aiVendor, isAPIKeyValid: true, status: KEY_STATUS_VALID, updateSuccessful: true })),
    vectorDBConfigStatusList: [],
  } }));
  server.route('GET /api/v1/profile', () => ({ json: { customerId: user.id, name: user.name, email: user.email, isDiscoverable: false } }));
  server.route('GET /api/v1/agents', () => ({ json: { agents: [] } }));
  server.route('GET /api/v1/providers', () => ({ json: { providers: [] } }));
}

/** Sync now on the Account page, as a person presses it, waited for. */
export async function syncNow(app: ElectronApplication, page: Page): Promise<void> {
  await page.goto(ACCOUNT_PAGE);
  const button = page.getByTestId('mac-account-sync-now');
  await expect(button).toBeEnabled({ timeout: 15_000 });
  await button.click();
  await expect.poll(async () => (await syncStatus(app)).phase, { timeout: 20_000 }).not.toBe('syncing');
}
