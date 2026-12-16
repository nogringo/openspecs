import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createRequestHandler } from "@react-router/express";
import { type WebSocket, WebSocketServer } from "ws";
import { clientAddress } from "~/lib/address.server";
import { information, MAX_MESSAGE_BYTES, relay } from "~/lib/relay.server";

// Compiled into the server build with the routes, so it shares their module instances.
const pages = createRequestHandler({
  build: () => import("virtual:react-router/server-build"),
});

/** How often a websocket must answer a ping to stay open: a dropped one keeps its subscriptions. */
const HEARTBEAT_MS = 30_000;

/** Every tab of every client behind one address, which is a whole office behind its NAT. */
const MAX_CONNECTIONS_PER_ADDRESS = 20;

/**
 * Stored events wait for each other to be written, so only live ones pile up
 * here, for a client that stopped reading.
 */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

/** NIP-11 asks for all three. */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

/** NIP-01: one endpoint, when a path would change nothing. */
const atRelay = (request: IncomingMessage): boolean =>
  new URL(request.url ?? "/", "http://relay").pathname === "/";

/** The pages, and at the relay's address the NIP-11 document a client asks for there. */
export const handler = (
  request: IncomingMessage,
  response: ServerResponse,
  next: (error?: unknown) => void,
) => {
  if (atRelay(request)) {
    response.setHeader("Vary", "Accept");
    if (request.method === "OPTIONS") {
      response.writeHead(204, CORS).end();
      return;
    }
    if (request.headers.accept?.includes("application/nostr+json")) {
      response
        .writeHead(200, { ...CORS, "Content-Type": "application/nostr+json" })
        .end(JSON.stringify(information()));
      return;
    }
  }
  return pages(request, response, next);
};

// A larger message closes the connection with 1009, as RFC 6455 has it.
const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
const answered = new WeakSet<WebSocket>();
const perAddress = new Map<string, number>();

const send = (socket: WebSocket, data: string): Promise<void> =>
  new Promise((written) => {
    if (socket.readyState !== socket.OPEN) return written();
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      socket.terminate();
      return written();
    }
    socket.send(data, () => written());
  });

sockets.on("connection", (socket: WebSocket, address: string) => {
  perAddress.set(address, (perAddress.get(address) ?? 0) + 1);
  answered.add(socket);
  socket.on("pong", () => answered.add(socket));
  // Followed by `close`, which is where the subscriptions go.
  socket.on("error", () => {});
  const peer = relay.connect((data) => send(socket, data), address);
  socket.on("message", (data) => {
    if (Buffer.isBuffer(data)) void peer.receive(data.toString("utf8"));
  });
  socket.on("close", () => {
    peer.close();
    const left = (perAddress.get(address) ?? 1) - 1;
    if (left > 0) perAddress.set(address, left);
    else perAddress.delete(address);
  });
});

setInterval(() => {
  for (const socket of sockets.clients) {
    if (!answered.has(socket)) {
      socket.terminate();
      continue;
    }
    answered.delete(socket);
    socket.ping();
  }
}, HEARTBEAT_MS).unref();

export const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
  if (!atRelay(request)) {
    socket.destroy();
    return;
  }
  const address = clientAddress(request);
  if ((perAddress.get(address) ?? 0) >= MAX_CONNECTIONS_PER_ADDRESS) {
    socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  sockets.handleUpgrade(request, socket, head, (websocket) => {
    sockets.emit("connection", websocket, address);
  });
};

/** Asks every client to go, so a server shutting down is not held open by them. */
export const closeSockets = (): void => {
  for (const socket of sockets.clients) socket.close(1001, "going away");
};
