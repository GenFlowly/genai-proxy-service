import { addLocalMcpServer, changeLocalMcpServer } from '../../services/connectorsService';
import { endpoints } from '../../config/endpoints';
import * as apiUtils from '../../utils/apiUtils';

jest.mock('../../utils/apiUtils', () => ({
    fetchWithRetry: jest.fn(),
}));

const fetchMock = apiUtils.fetchWithRetry as jest.Mock;

const REQUEST = {
    name: 'Playwright',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    secretNames: ['GITHUB_TOKEN'],
};

const SERVER = { id: 'lms_1', ...REQUEST, tools: [], toolsReportedAt: null };

describe('local MCP servers', () => {
    beforeEach(() => fetchMock.mockReset());

    test('adding one posts how to start it and its secrets\' names, once', async () => {
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => SERVER });

        await expect(addLocalMcpServer('test-token', REQUEST)).resolves.toEqual(SERVER);

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(endpoints.localMcpServers);
        expect(init.method).toBe('POST');
        expect(init.retries).toBe(0);
        expect(init.headers.Authorization).toBe('Bearer test-token');
        expect(JSON.parse(init.body)).toEqual(REQUEST);
    });

    test('changing one puts it under its id', async () => {
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => SERVER });

        await changeLocalMcpServer('test-token', 'lms_1', REQUEST);

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(endpoints.localMcpServer('lms_1'));
        expect(init.method).toBe('PUT');
        expect(JSON.parse(init.body)).toEqual(REQUEST);
    });

    test("a refusal reads in the app's wording of its code", async () => {
        fetchMock.mockResolvedValueOnce({
            ok: false, status: 409, statusText: 'Conflict',
            text: async () => JSON.stringify({
                error: "You already have a local MCP server named 'Playwright'.",
                code: 'LOCAL_MCP_SERVER_NAME_TAKEN',
                params: { name: 'Playwright' },
            }),
        });

        await expect(addLocalMcpServer('test-token', REQUEST))
            .rejects.toThrow("You already have a local MCP server named 'Playwright'.");
    });

    test('a refusal of an unknown code keeps the server\'s English', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: false, status: 400, statusText: 'Bad Request',
            text: async () => JSON.stringify({ error: 'Something new went wrong.', code: 'SOME_FUTURE_CODE' }),
        });

        await expect(changeLocalMcpServer('test-token', 'lms_1', REQUEST)).rejects.toThrow('Something new went wrong.');
    });
});
