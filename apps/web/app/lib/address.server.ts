import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

/** Loopback and private ranges: where the proxy in front of this server talks from. */
const NEARBY = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;

const unmapped = (address: string): string => address.replace(/^::ffff:(?=\d+\.)/i, "");

/** The first four groups of an IPv6 address: one subscriber is handed a whole /64. */
const network64 = (address: string): string => {
  const [head = "", tail] = address.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
};

/**
 * Who a request counts against when rates are kept. The last `X-Forwarded-For`
 * entry is believed only from a proxy nearby, since it is what that proxy saw:
 * Caddy drops whatever a client sent in that header. From anywhere else the
 * header is the client's own word, and the connection's address is used.
 */
export const clientAddress = (request: IncomingMessage): string => {
  const peer = unmapped(request.socket.remoteAddress ?? "");
  const header = request.headers["x-forwarded-for"];
  const chain = Array.isArray(header) ? header.join(",") : header;
  const forwarded = NEARBY.test(peer) ? chain?.split(",").at(-1)?.trim() : undefined;
  const address = forwarded !== undefined && isIP(unmapped(forwarded)) ? unmapped(forwarded) : peer;
  return isIP(address) === 6 ? network64(address) : address;
};
