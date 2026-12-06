import { describe, expect, it } from "vitest";
import { changesPath, connectPath, diffPath, returnTo, specForkPath } from "./paths";

describe("diffPath", () => {
  it("says nothing about the other side's address where it is the same", () => {
    expect(diffPath("npub1abc", "nip-07", "npub1def")).toBe("/spec/npub1abc/nip-07/diff/npub1def");
    expect(diffPath("npub1abc", "nip-07", "npub1def", "nip-07")).toBe(
      "/spec/npub1abc/nip-07/diff/npub1def",
    );
  });

  it("carries the address of a copy that renamed itself", () => {
    expect(diffPath("npub1abc", "nip-07", "npub1def", "nip-07 mine")).toBe(
      "/spec/npub1abc/nip-07/diff/npub1def/nip-07%20mine",
    );
  });
});

describe("changesPath", () => {
  it("names the later version only where it is not the current one", () => {
    expect(changesPath("npub1abc", "a b", "v1")).toBe("/spec/npub1abc/a%20b/history/v1/changes");
    expect(changesPath("npub1abc", "a b", "v1", "v2")).toBe(
      "/spec/npub1abc/a%20b/history/v1/changes/v2",
    );
  });
});

describe("specForkPath", () => {
  it("hangs off the document a fork starts from", () => {
    expect(specForkPath("npub1abc", "nip-07")).toBe("/spec/npub1abc/nip-07/fork");
  });

  it("encodes an address that would otherwise read as a path", () => {
    expect(specForkPath("npub1abc", "a b/c")).toBe("/spec/npub1abc/a%20b%2Fc/fork");
  });
});

describe("connectPath", () => {
  it("is the bare address when nothing sent anybody there", () => {
    expect(connectPath()).toBe("/connect");
    expect(connectPath("")).toBe("/connect");
  });

  it("carries where the reader was, query and all", () => {
    expect(connectPath("/specs?topic=nostr&page=2")).toBe(
      "/connect?next=%2Fspecs%3Ftopic%3Dnostr%26page%3D2",
    );
  });
});

describe("returnTo", () => {
  it("keeps a path on this site", () => {
    expect(returnTo("/spec/npub1abc/nip-07")).toBe("/spec/npub1abc/nip-07");
    expect(returnTo("/specs?topic=nostr")).toBe("/specs?topic=nostr");
  });

  it("falls back home when nothing said where to go", () => {
    expect(returnTo(null)).toBe("/");
    expect(returnTo("")).toBe("/");
  });

  it("never sends anybody back to the door itself", () => {
    expect(returnTo("/connect")).toBe("/");
    expect(returnTo("/connect?next=%2Fabout")).toBe("/");
  });

  it("refuses another origin, however it is spelled", () => {
    expect(returnTo("https://example.com/phish")).toBe("/");
    expect(returnTo("//example.com/phish")).toBe("/");
    expect(returnTo("/\\example.com/phish")).toBe("/");
    expect(returnTo("javascript:alert(1)")).toBe("/");
  });
});
