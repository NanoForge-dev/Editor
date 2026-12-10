import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from './test';

/** A hosted (ONLINE) editor of its own, next to the suite's local one (4790). */
const PORT = 4791;
const URL = `http://127.0.0.1:${PORT}`;
/** Where the sign-in button leads. Nothing listens there: the test never calls a real API. */
const LOGIN = 'http://127.0.0.1:9/login';

let server: ChildProcess | undefined;
let folder: string;
/** What the hosted editor wrote to stderr: why it could not start, in the failure message. */
let stderr = '';

const healthy = () =>
  fetch(`${URL}/healthz`).then(
    (response) => response.ok,
    () => false,
  );

test.beforeAll(async () => {
  /** An orphan from a crashed run would answer the health check in place of this server. */
  if (await healthy())
    throw new Error(`Port ${PORT} is already in use: stop what listens there, then run again.`);
  folder = mkdtempSync(join(tmpdir(), 'nf-online-e2e-'));
  const child = spawn('bun', ['./dist/index.js'], {
    cwd: join(import.meta.dirname, '..'),
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      PUBLIC_MODE: 'ONLINE',
      PORT: String(PORT),
      HOST: '127.0.0.1',
      FS_ROOT: folder,
      DATA_DIR: join(folder, '.data'),
      API_URL: 'http://127.0.0.1:9',
      API_KEY: 'e2e',
      PUBLIC_PM_URL: LOGIN,
    },
  });
  server = child;
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<never>((_, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) =>
      reject(
        new Error(
          `The hosted editor on port ${PORT} exited (${signal ?? `code ${code}`}) before answering:\n${stderr}`,
        ),
      ),
    );
  });
  await Promise.race([expect.poll(healthy, { timeout: 30_000 }).toBe(true), exited]);
});

test.afterAll(async () => {
  /** Waits for it to go: a retry's health check must not find it still answering. */
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server!.once('exit', resolve));
    server.kill();
    await exited;
  }
  if (folder) rmSync(folder, { recursive: true, force: true });
});

test('a hosted editor asks a signed-out visitor to sign in', async ({ page }) => {
  const refused: string[] = [];
  page.on('response', (response) => {
    if (response.status() === 401) refused.push(response.url());
  });
  /** Subscriptions are refused over the WebSocket, not as a 401 response. */
  page.on('websocket', (socket) =>
    socket.on('framereceived', ({ payload }) => {
      if (String(payload).includes('UNAUTHORIZED')) refused.push(String(payload));
    }),
  );
  await page.goto(URL);
  await expect(page.getByRole('heading', { name: 'Sign in to open your projects' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole('button', { name: 'Sign in on NanoForge' })).toBeVisible();
  await expect(page.getByText('The editor failed to start')).toHaveCount(0);
  /** Signed out, the editor makes no call that needs a user. */
  expect(refused, 'calls refused for want of a user').toEqual([]);
});

test('a hosted editor breaks none of its Content Security Policy', async ({ page }) => {
  /** The event, not the console: Firefox words its message without "Content Security Policy". */
  await page.addInitScript(() => {
    const seen: string[] = ((window as unknown as { cspViolations: string[] }).cspViolations = []);
    document.addEventListener('securitypolicyviolation', (event) =>
      seen.push(`${event.effectiveDirective} ${event.blockedURI}`),
    );
  });
  await page.goto(URL);
  await expect(page.getByRole('heading', { name: 'Sign in to open your projects' })).toBeVisible({
    timeout: 15_000,
  });
  expect(
    await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations),
  ).toEqual([]);
});

test('a signed-out visitor opening a project is asked to sign in', async ({ page }) => {
  await page.goto(`${URL}/project/any`);
  await expect(page.getByRole('heading', { name: 'Sign in to open this project' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText('Your session expired')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
});
