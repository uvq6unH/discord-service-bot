import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: './tests',
  test: {
    environment: 'node',
    setupFiles: existsSync('./tests/setup/testIsolation.js') ? ['./tests/setup/testIsolation.js'] : [],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.js'],
      exclude: [
        'src/scratch/**',
        'src/data/**',
        '**/*.test.js',
        'dashboard/**',
        'public-react/**',
        'cloudflare-worker/**',
        'coverage/**',
      ],
      reporter: ['text', 'json-summary', 'html'],
      thresholds: {
        lines: 65,
        statements: 62,
        functions: 55,
        branches: 53,
      },
    },
  },
});
