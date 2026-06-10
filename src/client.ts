/**
 * Home Assistant REST API client.
 *
 * Env vars are validated at startup in index.ts. client.ts itself is side-effect-free
 * so it can be safely imported in tests without triggering process.exit.
 */

const rawUrl = process.env.HASS_URL ?? '';

/** Base HTTP(S) URL of the Home Assistant instance, without a trailing slash. */
export const BASE_URL = rawUrl.replace(/\/+$/, '');

const HASS_TOKEN = process.env.HASS_TOKEN ?? '';

// check_config can take a while on large installs; everything else is fast.
const API_TIMEOUT_MS = 60_000;

/** Error carrying the HA HTTP status code and response body for tool error reporting. */
export class HaApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
    method: string,
    path: string,
  ) {
    super(`HA API ${method} ${path} failed with HTTP ${status}: ${body || '(empty body)'}`);
    this.name = 'HaApiError';
  }
}

async function haRequest(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<unknown> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${HASS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const text = await response.text();

    if (!response.ok) {
      throw new HaApiError(response.status, text.slice(0, 2000), method, path);
    }

    // Most endpoints return JSON; /api/error_log returns plain text.
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      throw new Error(
        `Request timed out after ${API_TIMEOUT_MS / 1000}s — is Home Assistant reachable at ${BASE_URL}?`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function haGet(path: string): Promise<unknown> {
  return haRequest('GET', path);
}

export async function haPost(path: string, body?: unknown): Promise<unknown> {
  return haRequest('POST', path, body ?? {});
}

export async function haDelete(path: string): Promise<unknown> {
  return haRequest('DELETE', path);
}
