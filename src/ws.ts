/**
 * Home Assistant WebSocket API client.
 *
 * Handles the auth_required -> auth -> auth_ok handshake, correlates
 * request/response pairs by incrementing id, and lazily reconnects whenever
 * the underlying socket has dropped. A connection-level failure on a call is
 * retried once on a fresh socket before being surfaced to the caller.
 */
import WebSocket from 'ws';

const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;

/** Error carrying the HA WebSocket error code + message for tool error reporting. */
export class HaWsError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    type: string,
  ) {
    super(`HA WebSocket command "${type}" failed (${code}): ${message}`);
    this.name = 'HaWsError';
  }
}

class WsConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WsConnectionError';
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  type: string;
}

export class HaWsClient {
  private ws: WebSocket | null = null;
  private connectPromise: Promise<WebSocket> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();

  constructor(
    private readonly hassUrl: string,
    private readonly token: string,
  ) {}

  /** Derive ws(s)://.../api/websocket from the HTTP(S) base URL. */
  private wsUrl(): string {
    const base = this.hassUrl.replace(/\/+$/, '');
    return `${base.replace(/^http/, 'ws')}/api/websocket`;
  }

  /**
   * Send a command and await its result. `payload` is merged into the message
   * alongside the auto-assigned `id` and the `type`.
   */
  async call(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    let lastErr: Error | undefined;
    // One transparent retry on connection-level failures (stale/dropped socket).
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ws = await this.connect();
        return await this.send(ws, type, payload);
      } catch (err) {
        lastErr = err as Error;
        if (err instanceof WsConnectionError) {
          this.teardown(err);
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new Error('WebSocket call failed');
  }

  /** Close the socket and reject anything in flight. Next call() reconnects. */
  close(): void {
    this.teardown(new WsConnectionError('Connection closed'));
  }

  private teardown(reason: Error): void {
    const ws = this.ws;
    this.ws = null;
    this.connectPromise = null;
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new WsConnectionError(`${reason.message} (while awaiting "${req.type}")`));
      this.pending.delete(id);
    }
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      try {
        ws.terminate();
      } catch {
        // already closed
      }
    }
  }

  /** Return an authenticated, open socket — reusing or (re)establishing as needed. */
  private connect(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.ws);
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl());
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        this.connectPromise = null;
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(err);
      };

      const connectTimer = setTimeout(
        () => fail(new WsConnectionError(`WebSocket auth handshake timed out after ${CONNECT_TIMEOUT_MS / 1000}s`)),
        CONNECT_TIMEOUT_MS,
      );
      connectTimer.unref?.();

      ws.on('error', (err) => fail(new WsConnectionError(`WebSocket error: ${err.message}`)));

      ws.on('close', (code) => {
        if (!settled) {
          fail(new WsConnectionError(`WebSocket closed during handshake (code ${code})`));
          return;
        }
        // Established connection dropped — reject in-flight calls; next call() reconnects.
        if (this.ws === ws) {
          this.teardown(new WsConnectionError(`WebSocket connection dropped (code ${code})`));
        }
      });

      ws.on('message', (data) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(data.toString()) as Record<string, unknown>;
        } catch {
          return; // ignore unparseable frames
        }

        switch (msg.type) {
          case 'auth_required':
            ws.send(JSON.stringify({ type: 'auth', access_token: this.token }));
            break;

          case 'auth_ok':
            settled = true;
            clearTimeout(connectTimer);
            this.ws = ws;
            this.connectPromise = null;
            resolve(ws);
            break;

          case 'auth_invalid':
            fail(new Error(`HA WebSocket auth rejected: ${String(msg.message ?? 'invalid access token')}`));
            break;

          case 'result':
            this.handleResult(msg);
            break;

          default:
            // events/pongs for subscriptions we don't use — ignore
            break;
        }
      });
    });

    return this.connectPromise;
  }

  private handleResult(msg: Record<string, unknown>): void {
    const id = msg.id as number;
    const req = this.pending.get(id);
    if (!req) return;
    this.pending.delete(id);
    clearTimeout(req.timer);

    if (msg.success) {
      req.resolve(msg.result);
    } else {
      const error = (msg.error ?? {}) as { code?: string; message?: string };
      req.reject(new HaWsError(error.code ?? 'unknown', error.message ?? 'Unknown error', req.type));
    }
  }

  private send(ws: WebSocket, type: string, payload: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`HA WebSocket command "${type}" timed out after ${REQUEST_TIMEOUT_MS / 1000}s`));
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer, type });

      ws.send(JSON.stringify({ id, type, ...payload }), (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new WsConnectionError(`WebSocket send failed: ${err.message}`));
        }
      });
    });
  }
}

// ── Default client (lazy singleton) ───────────────────────────────────────────

let defaultClient: HaWsClient | null = null;

function getDefaultClient(): HaWsClient {
  if (!defaultClient) {
    defaultClient = new HaWsClient(process.env.HASS_URL ?? '', process.env.HASS_TOKEN ?? '');
  }
  return defaultClient;
}

/** Send a command over the shared HA WebSocket connection. */
export async function wsCall(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
  return getDefaultClient().call(type, payload);
}
