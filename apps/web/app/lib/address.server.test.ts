import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { clientAddress } from "./address.server";

const requestFrom = (remoteAddress: string, forwardedFor?: string): IncomingMessage =>
  ({
    socket: { remoteAddress },
    headers: forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor },
  }) as IncomingMessage;

describe("clientAddress", () => {
  it("believes the last forwarded entry from a proxy nearby", () => {
    expect(clientAddress(requestFrom("172.18.0.5", "203.0.113.9"))).toBe("203.0.113.9");
    expect(clientAddress(requestFrom("::ffff:127.0.0.1", "10.0.0.1, 203.0.113.9"))).toBe(
      "203.0.113.9",
    );
  });

  it("ignores the header from anyone else, who could write anything in it", () => {
    expect(clientAddress(requestFrom("198.51.100.4", "203.0.113.9"))).toBe("198.51.100.4");
  });

  it("falls back on the connection when the header holds no address", () => {
    expect(clientAddress(requestFrom("127.0.0.1", "unknown"))).toBe("127.0.0.1");
    expect(clientAddress(requestFrom("127.0.0.1"))).toBe("127.0.0.1");
  });

  it("counts a whole IPv6 /64 as one address", () => {
    expect(clientAddress(requestFrom("2001:db8:aa:bb:1:2:3:4"))).toBe("2001:db8:aa:bb::/64");
    expect(clientAddress(requestFrom("2001:db8::1"))).toBe("2001:db8:0:0::/64");
    expect(clientAddress(requestFrom("::1", "2001:0db8:00aa::9"))).toBe("2001:db8:aa:0::/64");
  });
});
