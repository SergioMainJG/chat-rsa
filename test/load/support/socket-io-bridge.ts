// Puts the Socket.IO wire format (Engine.IO v4 / Socket.IO v5 over WebSocket, as the NestJS gateway
// serves it at `/socket.io/`) in front of the legacy `/ws` gateway, so the k6 messaging script
// talks to the fake server exactly as it talks to the real one. Every other request is forwarded
// unchanged, so the REST routes, guards and rate limits stay the real ones.
//
// Mapping (the NestJS gateway's behaviour, messaging.gateway.ts):
// - `40{"token"}` opens the legacy socket with that token as its bearer; once it opens the client
//   gets `40{"sid"}`, and a refused upgrade answers `44` (connect_error). Like a real Socket.IO
//   server, a connect_error leaves the Engine.IO transport open (and pinged): the client must close
//   it, or its k6 iteration never ends.
// - `42["event", payload]` from the client becomes the legacy frame `{ type: event, ...payload }`,
//   and each legacy frame becomes `42["type", payload]`.
// - The legacy close 4001 (session ended) becomes an `error` event of code `auth_failed`, then
//   `41` (disconnect), as the gateway's `refuse()` does; any other close is a plain `41`.
// - The bridge pings every PING_INTERVAL_MS and drops a client that does not pong in time, so a k6
//   client that never answers pings fails its checks here too.

const SOCKET_IO_PATH = '/socket.io/';
const LEGACY_PROTOCOL = 'chat-rsa.v1';
const AUTH_FAILED_CLOSE = 4001;
/** Short, so every smoke socket lives through several pings (Socket.IO defaults to 25 s / 20 s). */
const PING_INTERVAL_MS = 100;
const PING_TIMEOUT_MS = 200;
/** `maxHttpBufferSize` of the NestJS gateway. */
const MAX_PAYLOAD = 131_072;

export type SocketIoBridge = {
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
};

type BridgeSocket = Bun.ServerWebSocket<Connection>;

type Connection = { readonly sid: string };

/** The mutable side of a bridged connection, kept apart from the socket it belongs to. */
type State = {
  backend: null | WebSocket;
  lastPong: number;
  pinger: null | ReturnType<typeof setInterval>;
};

const states = new WeakMap<BridgeSocket, State>();

/** The legacy frame `data` as a Socket.IO event packet; null when it is not a frame. */
function eventPacketOf(data: string): null | string {
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) {
      return null;
    }
    const { type, ...payload } = parsed;
    return typeof type === 'string' ? `42${JSON.stringify([type, payload])}` : null;
  } catch {
    return null;
  }
}

/** The legacy frame of a client event packet body (`["event", payload]`); null when malformed. */
function legacyFrameOf(body: string): null | string {
  try {
    const parsed: unknown = JSON.parse(body.replace(/^\d+/u, ''));
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') {
      return null;
    }
    const payload: unknown = parsed[1];
    const fields = typeof payload === 'object' && payload !== null ? payload : {};
    return JSON.stringify({ ...fields, type: parsed[0] });
  } catch {
    return null;
  }
}

function onPacket(ws: BridgeSocket, legacyWsUrl: string, packet: string): void {
  const state = stateOf(ws);
  if (packet === '3') {
    state.lastPong = Date.now();
  } else if (packet.startsWith('40')) {
    openBackend(ws, legacyWsUrl, tokenOf(packet.slice(2)));
  } else if (packet.startsWith('42')) {
    const frame = legacyFrameOf(packet.slice(2));
    if (frame !== null && state.backend?.readyState === WebSocket.OPEN) {
      state.backend.send(frame);
    }
  } else if (packet === '41' || packet === '1') {
    shutDown(ws);
    ws.close();
  }
}

/** Opens the legacy socket for a `40` connect packet and relays it both ways. */
function openBackend(ws: BridgeSocket, legacyWsUrl: string, token: string): void {
  const state = stateOf(ws);
  if (state.backend !== null) {
    return;
  }
  const backend = new WebSocket(legacyWsUrl, [LEGACY_PROTOCOL, `bearer.${token}`]);
  state.backend = backend;
  let opened = false;
  backend.addEventListener('open', () => {
    opened = true;
    ws.send(`40${JSON.stringify({ sid: ws.data.sid })}`);
  });
  backend.addEventListener('message', (event) => {
    const packet = eventPacketOf(String(event.data));
    if (packet !== null) {
      ws.send(packet);
    }
  });
  backend.addEventListener('close', (event) => {
    if (state.backend !== backend) {
      return;
    }
    state.backend = null;
    if (!opened) {
      const data = { code: 'auth_failed', message: 'Unauthorized', ref: null };
      ws.send(`44${JSON.stringify({ data, message: 'Unauthorized' })}`);
      // Only the namespace connect failed: the transport stays open for another `40`.
      return;
    }
    if (event.code === AUTH_FAILED_CLOSE) {
      const reason = event.reason === '' ? 'Session revoked' : event.reason;
      ws.send(
        `42${JSON.stringify(['error', { code: 'auth_failed', message: reason, ref: null }])}`,
      );
      ws.send('41');
    } else {
      ws.send('41');
    }
    ws.close();
  });
}

function shutDown(ws: BridgeSocket): void {
  const state = stateOf(ws);
  if (state.pinger !== null) {
    clearInterval(state.pinger);
    state.pinger = null;
  }
  state.backend?.close();
  state.backend = null;
}

function stateOf(ws: BridgeSocket): State {
  let state = states.get(ws);
  if (state === undefined) {
    state = { backend: null, lastPong: Date.now(), pinger: null };
    states.set(ws, state);
  }
  return state;
}

function tokenOf(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body === '' ? '{}' : body);
    return typeof parsed === 'object' &&
      parsed !== null &&
      'token' in parsed &&
      typeof parsed.token === 'string'
      ? parsed.token
      : '';
  } catch {
    return '';
  }
}

/** Listens on a fresh port: `/socket.io/` is bridged to `legacyBaseUrl`'s `/ws`, the rest proxied. */
export function startSocketIoBridge(legacyBaseUrl: string): SocketIoBridge {
  const legacyWsUrl = `${legacyBaseUrl.replace(/^http/u, 'ws')}/ws`;
  const server = Bun.serve<Connection>({
    fetch: async (request, bridge) => {
      const url = new URL(request.url);
      if (url.pathname === SOCKET_IO_PATH) {
        const query = url.searchParams;
        if (query.get('EIO') !== '4' || query.get('transport') !== 'websocket') {
          return Response.json({ code: 0, message: 'Transport unknown' }, { status: 400 });
        }
        return bridge.upgrade(request, { data: { sid: crypto.randomUUID() } })
          ? undefined
          : new Response('Expected a WebSocket upgrade', { status: 400 });
      }
      const headers = new Headers(request.headers);
      headers.delete('host');
      return fetch(`${legacyBaseUrl}${url.pathname}${url.search}`, {
        body: request.method === 'GET' || request.method === 'HEAD' ? null : await request.text(),
        headers,
        method: request.method,
        redirect: 'manual',
      });
    },
    port: 0,
    websocket: {
      close: (ws) => {
        shutDown(ws);
      },
      message: (ws, message) => {
        onPacket(ws, legacyWsUrl, String(message));
      },
      open: (ws) => {
        const handshake = {
          maxPayload: MAX_PAYLOAD,
          pingInterval: PING_INTERVAL_MS,
          pingTimeout: PING_TIMEOUT_MS,
          sid: ws.data.sid,
          upgrades: [],
        };
        ws.send(`0${JSON.stringify(handshake)}`);
        const state = stateOf(ws);
        state.pinger = setInterval(() => {
          if (Date.now() - state.lastPong > PING_INTERVAL_MS + PING_TIMEOUT_MS) {
            shutDown(ws);
            ws.close();
            return;
          }
          ws.send('2');
        }, PING_INTERVAL_MS);
      },
    },
  });
  return {
    baseUrl: `http://localhost:${server.port}`,
    stop: async () => {
      await server.stop(true);
    },
  };
}
