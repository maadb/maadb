// ============================================================================
// A real server process (dist/cli.js) asked to stop while a client holds an idle event stream
// ============================================================================

import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { makeTokenFixture } from '../support/token-fixture.js';

const CLI = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

// Windows has no SIGTERM to handle.
describe.skipIf(process.platform === 'win32')('SIGTERM', () => {
  it('stops the server, and the last log line is written', async () => {
    const tokens = await makeTokenFixture();
    const project = path.join(tokens.tmpRoot, 'p');
    mkdirSync(project);
    const instance = path.join(tokens.tmpRoot, 'instance.yaml');
    writeFileSync(instance, `name: t\nprojects:\n  - name: p\n    path: ${project}\n    role: admin\n`);

    const port = 20_000 + Math.floor(Math.random() * 10_000);
    const child = spawn(process.execPath, [CLI, 'serve', '--instance', instance,
      '--transport', 'http', '--http-host', '127.0.0.1', '--http-port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    child.stderr.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));

    const client = new Client({ name: 'test', version: '0' });
    try {
      await expect.poll(() => log, { timeout: 15_000 }).toContain('Server started');
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`),
        { requestInit: { headers: { authorization: `Bearer ${tokens.plaintext}` } } });
      client.onerror = () => {};
      await client.connect(transport);
      await client.listTools();

      child.kill('SIGTERM');
      const code = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r('still running'), 8_000))]);
      expect(code).toBe(0);
      expect(log).toContain('"event":"shutdown_complete"');
    } finally {
      child.kill('SIGKILL');
      await client.close().catch(() => {});
      await tokens.cleanup();
    }
  }, 30_000);
});
