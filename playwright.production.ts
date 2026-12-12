import { defineConfig } from '@playwright/test';
import config from './playwright.config';

const origin = 'http://127.0.0.1:4197';

export default defineConfig({
	...config,
	testIgnore: [],
	testMatch: '**/offline-production.spec.ts',
	projects: config.projects?.filter(
		({ name }) => name === 'Desktop Chrome' || name === 'Mobile Chrome'
	),
	use: { ...config.use, baseURL: origin, trace: 'retain-on-failure' },
	retries: 0,
	reporter: 'list',
	webServer: [
		{
			command: 'node signaling-server.js',
			env: {
				HOST: '127.0.0.1',
				PORT: '3916',
				ALLOWED_ORIGINS: origin,
				RATE_LIMIT_CONNECTION_ATTEMPTS_PER_MINUTE: '240'
			},
			url: 'http://127.0.0.1:3916/health'
		},
		{
			command: 'node build',
			env: { HOST: '127.0.0.1', PORT: '4197', ORIGIN: origin },
			url: origin
		}
	]
});
