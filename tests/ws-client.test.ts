/**
 * HaWsClient protocol tests against an in-process mock Home Assistant
 * WebSocket server: auth handshake, request/response correlation, command
 * errors, and reconnect after a dropped connection.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WebSocketServer, WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { HaWsClient, HaWsError } from '../src/ws.js';

const TOKEN = 'test-hass-token';

type CommandHandler = (msg: Record<string, unknown>, ws: WebSocket) => void;

interface MockHa {
  url: string;
  wss: WebSocketServer;
  authAttempts: string[];
  connections: number;
  close: () => Promise<void>;
}

/** Minimal mock of HA's /api/websocket: auth_required -> auth -> auth_ok|auth_invalid. */
async function startMockHa(handlers: Record<string, CommandHandler>): Promise<MockHa> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const { port } = wss.address() as AddressInfo;

  const mock: MockHa = {
    url: `http://127.0.0.1:${port}`,
    wss,
    authAttempts: [],
    connections: 0,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  };

  wss.on('connection', (ws) => {
    mock.connections++;
    let authed = false;
    ws.send(JSON.stringify({ type: 'auth_required', ha_version: '2026.6.0' }));

    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as Record<string, unknown>;

      if (msg.type === 'auth') {
        mock.authAttempts.push(String(msg.access_token));
        if (msg.access_token === TOKEN) {
          authed = true;
          ws.send(JSON.stringify({ type: 'auth_ok', ha_version: '2026.6.0' }));
        } else {
          ws.send(JSON.stringify({ type: 'auth_invalid', message: 'Invalid access token' }));
          ws.close();
        }
        return;
      }

      if (!authed) return;
      const handler = handlers[String(msg.type)];
      if (handler) {
        handler(msg, ws);
      } else {
        ws.send(
          JSON.stringify({
            id: msg.id,
            type: 'result',
            success: false,
            error: { code: 'unknown_command', message: `Unknown command: ${String(msg.type)}` },
          }),
        );
      }
    });
  });

  return mock;
}

function ok(result: unknown): CommandHandler {
  return (msg, ws) =>
    ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result }));
}

let mock: MockHa | undefined;
let client: HaWsClient | undefined;

afterEach(async () => {
  client?.close();
  client = undefined;
  await mock?.close();
  mock = undefined;
});

describe('HaWsClient', () => {
  it('performs the auth handshake and resolves a command result', async () => {
    mock = await startMockHa({
      'config/area_registry/list': ok([{ area_id: 'kitchen', name: 'Kitchen' }]),
    });
    client = new HaWsClient(mock.url, TOKEN);

    const result = await client.call('config/area_registry/list');

    expect(mock.authAttempts).toEqual([TOKEN]);
    expect(result).toEqual([{ area_id: 'kitchen', name: 'Kitchen' }]);
  });

  it('reuses one connection and correlates concurrent commands by id', async () => {
    mock = await startMockHa({
      echo: (msg, ws) =>
        ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: msg.value })),
    });
    client = new HaWsClient(mock.url, TOKEN);

    const [a, b, c] = await Promise.all([
      client.call('echo', { value: 'a' }),
      client.call('echo', { value: 'b' }),
      client.call('echo', { value: 'c' }),
    ]);

    expect([a, b, c]).toEqual(['a', 'b', 'c']);
    expect(mock.connections).toBe(1);
  });

  it('rejects with HaWsError carrying the HA error code and message', async () => {
    mock = await startMockHa({});
    client = new HaWsClient(mock.url, TOKEN);

    await expect(client.call('config/bogus/list')).rejects.toThrowError(HaWsError);
    await expect(client.call('config/bogus/list')).rejects.toThrow(/unknown_command/);
  });

  it('rejects when the access token is invalid', async () => {
    mock = await startMockHa({});
    client = new HaWsClient(mock.url, 'wrong-token');

    await expect(client.call('config/area_registry/list')).rejects.toThrow(/auth rejected/i);
  });

  it('reconnects after the connection drops', async () => {
    mock = await startMockHa({ ping: ok('pong') });
    client = new HaWsClient(mock.url, TOKEN);

    expect(await client.call('ping')).toBe('pong');
    expect(mock.connections).toBe(1);

    // Drop every server-side socket, then wait for the client to notice.
    for (const ws of mock.wss.clients) ws.terminate();
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(await client.call('ping')).toBe('pong');
    expect(mock.connections).toBe(2);
  });

  it('retries a call transparently when the socket dies mid-flight', async () => {
    let killed = false;
    mock = await startMockHa({
      flaky: (msg, ws) => {
        if (!killed) {
          killed = true;
          ws.terminate(); // die without responding
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: 'recovered' }));
      },
    });
    client = new HaWsClient(mock.url, TOKEN);

    expect(await client.call('flaky')).toBe('recovered');
    expect(mock.connections).toBe(2);
  });
});
