import * as $protobuf from 'protobufjs/minimal';
import Long from 'long';
import { MIDEN_RPC_URL } from '@/config/psm';
import { miden } from './proto/miden_node';
import { accountIdPartsFromHex, type WireTransactionRecord } from './decode';

/**
 * A minimal gRPC-web client for the two node calls the browser SDK does not wrap:
 * `SyncTransactions` (an account's on-chain transaction records) and `Status` (the chain tip).
 *
 * The node speaks binary gRPC-web (`application/grpc-web+proto`) with the gRPC status in the
 * body's trailer frame, or in the response headers when it refuses a request outright. It checks
 * the `accept` header's media type (see {@link acceptHeader}). Messages are encoded with the static protobufjs
 * code in `./proto/miden_node.js`, generated from the node's `rpc.proto` -- see
 * `./proto/README.md` for how to regenerate it after a node bump. It must stay static code:
 * protobufjs's reflection runtime (`Root.fromJSON`) compiles codecs with `new Function`, which
 * the production CSP (no 'unsafe-eval', see `@/lib/securityHeaders`) rejects.
 */

// protobufjs finds `long` through an `eval("require")` probe that no browser bundle can satisfy;
// without it the u64 account id parts (above 2^53) would round through a double.
$protobuf.util.Long = Long;
$protobuf.configure();

const SERVICE = 'miden.node.v1.NodeService';
const MEDIA_TYPE = 'application/vnd.miden';
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * The `accept` header for a call to a node that reports `version` in its `Status`: the node's
 * media type with the node's own version, the same way `@/lib/nodeRegistration` builds the header
 * for `RegisterAccount` (which additionally needs the genesis commitment; read calls do not).
 *
 * Nothing is pinned here. The 0.18.4 nodes behind testnet, devnet and mainnet (checked
 * 2026-12-17) answer `SyncTransactions` whatever version the header names, or with none, and
 * refuse only a foreign media type or a wrong genesis; naming the node's own version is right
 * for those and for a node that does compare versions. A `Status` version that is not a plain
 * semver is left out rather than put into a header.
 */
export function acceptHeader(version: string | null | undefined): string {
  return version && SEMVER.test(version) ? `${MEDIA_TYPE}; version=${version}` : MEDIA_TYPE;
}

const { StatusRequest, StatusResponse, SyncTransactionsRequest, SyncTransactionsResponse } = miden.node.v1;

/** The wire codec for the two calls, kept separate from the transport so it can be unit-tested. */
export const codec = {
  encodeStatusRequest: (): Uint8Array => StatusRequest.encode(StatusRequest.create()).finish(),
  decodeStatusResponse: (bytes: Uint8Array): miden.node.v1.IStatusResponse => StatusResponse.decode(bytes),
  encodeSyncTransactionsRequest: (request: miden.node.v1.ISyncTransactionsRequest): Uint8Array =>
    SyncTransactionsRequest.encode(SyncTransactionsRequest.fromObject(request)).finish(),
  decodeSyncTransactionsResponse: (bytes: Uint8Array): miden.node.v1.ISyncTransactionsResponse =>
    SyncTransactionsResponse.decode(bytes),
};

function decodeMessage(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Splits a gRPC-web body into its message frames. A call counts as successful only with an explicit
 * `grpc-status: 0`, in a trailer frame or (`headerStatusOk`) in the response headers: a body that
 * ends without one, or inside a frame, may be missing messages or the node's error, so it is never
 * read as a complete answer. A non-OK status throws with the node's message.
 */
export function parseGrpcWebFrames(body: Uint8Array, { headerStatusOk = false }: { headerStatusOk?: boolean } = {}): Uint8Array[] {
  const messages: Uint8Array[] = [];
  let ok = headerStatusOk;
  let off = 0;
  while (off < body.length) {
    if (body.length - off < 5) throw new Error('node returned a truncated gRPC-web frame header');
    const flag = body[off];
    const len = new DataView(body.buffer, body.byteOffset + off + 1, 4).getUint32(0);
    off += 5;
    if (len > body.length - off) throw new Error('node returned a truncated gRPC-web frame');
    const frame = body.subarray(off, off + len);
    off += len;
    if (flag & 0x80) {
      const trailer = new TextDecoder().decode(frame);
      const status = /grpc-status:\s*(\d+)/i.exec(trailer);
      if (!status) continue;
      if (status[1] !== '0') {
        const message = /grpc-message:\s*([^\r\n]*)/i.exec(trailer)?.[1] ?? '';
        throw new Error(`node returned grpc-status ${status[1]}: ${decodeMessage(message)}`);
      }
      ok = true;
    } else {
      messages.push(frame);
    }
  }
  if (!ok) throw new Error('node returned no grpc-status trailer, so the response may be incomplete');
  return messages;
}

/** How long one node request may take before it is given up. */
export const NODE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Runs `request` with a signal that aborts after {@link NODE_REQUEST_TIMEOUT_MS} or when `signal`
 * does. Never started for a signal already aborted.
 */
async function withDeadline<T>(method: string, signal: AbortSignal | undefined, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`node ${method} did not answer within ${NODE_REQUEST_TIMEOUT_MS / 1000} s`)),
    NODE_REQUEST_TIMEOUT_MS,
  );
  const forward = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', forward, { once: true });
  try {
    return await request(controller.signal);
  } catch (err) {
    // A fetch aborted by the deadline rejects with an AbortError; report why instead.
    if (controller.signal.aborted) throw controller.signal.reason ?? err;
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forward);
  }
}

async function unary(method: string, requestBytes: Uint8Array, accept?: string, signal?: AbortSignal): Promise<Uint8Array> {
  const frame = new Uint8Array(5 + requestBytes.length);
  new DataView(frame.buffer).setUint32(1, requestBytes.length);
  frame.set(requestBytes, 5);
  return withDeadline(method, signal, async (deadline) => {
    const res = await fetch(`${MIDEN_RPC_URL.replace(/\/$/, '')}/${SERVICE}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1', ...(accept ? { accept } : {}) },
      body: frame,
      signal: deadline,
    });
    return readUnary(method, res);
  });
}

async function readUnary(method: string, res: Response): Promise<Uint8Array> {
  if (!res.ok) throw new Error(`node ${method} failed: HTTP ${res.status}`);
  // A request the node refuses before handling it (e.g. on its accept header) is answered with
  // the status in the response headers and no body.
  const headerStatus = res.headers.get('grpc-status');
  if (headerStatus && headerStatus !== '0') {
    throw new Error(`node returned grpc-status ${headerStatus}: ${decodeMessage(res.headers.get('grpc-message') ?? '')}`);
  }
  let body = new Uint8Array(await res.arrayBuffer());
  if ((res.headers.get('content-type') ?? '').includes('text')) {
    body = Uint8Array.from(atob(new TextDecoder().decode(body)), (c) => c.charCodeAt(0));
  }
  const messages = parseGrpcWebFrames(body, { headerStatusOk: headerStatus === '0' });
  if (messages.length === 0) throw new Error(`node ${method} returned no message`);
  return messages[0];
}

/** The node's current chain tip (block number) and the version it reports, from `Status`. */
export async function fetchNodeStatus(signal?: AbortSignal): Promise<{ chainTip: number; version: string }> {
  // No version is known before this call; like `nodeRegistration`, Status is asked for without one.
  const res = codec.decodeStatusResponse(await unary('Status', codec.encodeStatusRequest(), undefined, signal));
  return { chainTip: Number(res.chainTip ?? 0), version: res.version ?? '' };
}

export interface AccountTransactionsPage {
  chainTip: number;
  records: WireTransactionRecord[];
  /** The last block the scan covered. */
  scannedToBlock: number;
  /**
   * `false` when the scan stopped before the chain tip (see {@link MAX_SYNC_PAGES}): `records`
   * then holds only the transactions up to `scannedToBlock`, and newer ones are missing.
   */
  complete: boolean;
}

/** How many `SyncTransactions` pages one history fetch follows before it stops and says so. */
export const MAX_SYNC_PAGES = 64;

/**
 * Every on-chain transaction of `accountIdHex` from `fromBlock` to the chain tip, following the
 * node's pagination (a page covers blocks up to `paginationInfo.blockNum`; the next starts after
 * it). The node rejects a `block_to` beyond its tip, so the tip is read first and reused.
 *
 * The scan is bounded: after {@link MAX_SYNC_PAGES} pages, or if the node answers with a page that
 * does not advance, it returns what it has with `complete: false` rather than passing a partial
 * history off as the whole one.
 */
export async function fetchAccountTransactions(
  accountIdHex: string,
  fromBlock = 0,
  /** Aborts the scan: the request in flight is cancelled and no further page is asked for. */
  signal?: AbortSignal,
): Promise<AccountTransactionsPage> {
  const { prefix, suffix } = accountIdPartsFromHex(accountIdHex);

  const status = await fetchNodeStatus(signal);
  const accept = acceptHeader(status.version);
  let chainTip = status.chainTip;
  const records: WireTransactionRecord[] = [];
  let from = fromBlock;
  let scannedToBlock = fromBlock - 1;
  for (let pages = 0; pages < MAX_SYNC_PAGES && scannedToBlock < chainTip; pages++) {
    const request = codec.encodeSyncTransactionsRequest({
      blockRange: { blockFrom: from, blockTo: chainTip },
      accountIds: [{ v1: { prefix: { value: Long.fromString(prefix, true) }, suffix: { value: Long.fromString(suffix, true) } } }],
    });
    const page = codec.decodeSyncTransactionsResponse(await unary('SyncTransactions', request, accept, signal)) as {
      paginationInfo?: { chainTip?: number; blockNum?: number } | null;
      transactions?: WireTransactionRecord[] | null;
    };
    records.push(...(page.transactions ?? []));
    const reached = Number(page.paginationInfo?.blockNum ?? chainTip);
    chainTip = Number(page.paginationInfo?.chainTip ?? chainTip);
    if (reached < from) break; // the node went backwards: stop, incomplete
    scannedToBlock = reached;
    from = reached + 1;
  }
  return { chainTip, records, scannedToBlock, complete: scannedToBlock >= chainTip };
}
