/** Unit tests. End-to-end tests are Playwright's (test/e2e), not Jest's. */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src', '<rootDir>/test'],
  testMatch: ['**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/', '/test/e2e/'],
  moduleNameMapper: { '^electron$': '<rootDir>/test/mocks/electron.ts' },
  // Every test that starts a login shell gets a clean one (test/cleanShell.ts).
  setupFiles: ['<rootDir>/test/jestSetup.ts'],
  // main.ts only wires the modules together; the end-to-end suite covers it.
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.test.ts', '!src/main/main.ts'],
  // The runner and the adapters run coding agents on the person's Mac: 80% of their lines.
  coverageThreshold: {
    global: { lines: 60 },
    './src/runner/': { lines: 80 },
    './src/adapters/': { lines: 80 },
    './src/agent-data/': { lines: 80 },
  },
};
