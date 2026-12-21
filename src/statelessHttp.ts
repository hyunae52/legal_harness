import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ServiceError } from './contracts.js';

export type RequestGuard = <T>(operation: () => Promise<T>) => Promise<T>;
export type ObserveDelivery = (finish: (failure?: string) => void) => void;
interface LifetimeOptions { responseMs: number; responseBytes: number; release: () => void }
type Connection = Pick<Server, 'connect' | 'close'>;

/** Transport lifetime and real application work are deliberately separate. */
export async function serveStateless(req: Request, res: Response,
  makeServer: (guard: RequestGuard, observe: ObserveDelivery) => Connection, options: LifetimeOptions,
  transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })) {
  let closed = false, server: Connection | undefined, closing: Promise<void> | undefined;
  // One request per stateless transport. Classify the final SDK envelope before
  // completing the usage record, even when the handler outlives the response.
  let delivery: ((failure?: string) => void) | undefined, failure: string | undefined;
  const observe: ObserveDelivery = finish => {
    if (closed) finish('REQUEST_CLOSED');
    else delivery = finish;
  };
  let settled!: () => void;
  const responseEnded = new Promise<void>(resolve => { settled = resolve; });
  const guard: RequestGuard = async operation => {
    if (closed || res.destroyed) throw new ServiceError(409, 'REQUEST_CLOSED');
    return operation();
  };
  const cleanup = () => {
    if (closing) return closing;
    closed = true;
    delivery?.(failure ?? (res.writableFinished ? undefined : 'REQUEST_CLOSED'));
    clearTimeout(timer);
    res.off('finish', end); res.off('close', end);
    options.release(); settled();
    // Mark cleanup before closing: close may synchronously emit another event.
    closing = Promise.resolve().then(() => server ? server.close() : transport.close()).catch(() => {});
    return closing;
  };
  const end = () => { void cleanup(); };
  const timer = setTimeout(() => { res.destroy(); end(); }, options.responseMs);
  timer.unref();
  res.once('finish', end); res.once('close', end);
  const send = transport.send.bind(transport);
  transport.send = async (message, sendOptions) => {
    if (closed) return;
    if (Buffer.byteLength(JSON.stringify(message)) > options.responseBytes) {
      if ('id' in message) {
        failure = 'RESPONSE_TOO_LARGE';
        return send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: failure } }, sendOptions);
      }
      throw new ServiceError(502, 'RESPONSE_TOO_LARGE');
    }
    if ('error' in message) failure = 'INTERNAL_ERROR';
    return send(message, sendOptions);
  };
  try {
    if (res.destroyed || res.writableEnded) return;
    server = makeServer(guard, observe);
    await Promise.race([server.connect(transport), responseEnded]);
    if (closed) return;
    await Promise.race([transport.handleRequest(req, res, req.body), responseEnded]);
    // A handler can return before the response has actually finished writing.
    if (!res.destroyed && !res.writableFinished) await responseEnded;
  } finally { await cleanup(); }
}
