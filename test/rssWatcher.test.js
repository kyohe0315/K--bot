const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createRSSCheck } = require("../rssWatcher");

const videoId = "ABCDEFGHIJK";
const url = `https://www.youtube.com/watch?v=${videoId}`;
const timestamp = Date.parse("2026-12-17T00:00:00Z");
const existing = { id: "10", author: { id: "bot" }, createdTimestamp: timestamp,
  content: `# きょへの新着動画！\nhttps://youtu.be/${videoId}?si=test` };

function fixture({ history = [], canRead = true, item = { link: url, pubDate: new Date(timestamp).toISOString() } } = {}) {
  const sends = [], fetches = [], savedNonces = new Map();
  let fail = 0;
  let saveBeforeError = false;
  const channel = {
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => canRead }),
    messages: { fetch: async ({ before, limit }) => {
      fetches.push(before);
      return new Map(history.filter(m => !before || BigInt(m.id) < BigInt(before))
        .sort((a,b) => Number(BigInt(b.id) - BigInt(a.id))).slice(0, limit).map(m => [m.id, m]));
    } },
    send: async opts => {
      sends.push(opts);
      if (opts.enforceNonce && savedNonces.has(opts.nonce)) return savedNonces.get(opts.nonce);
      if (fail && !saveBeforeError) { fail--; throw new Error("send failed"); }
      const message = { ...existing, id: String(1000 + sends.length), content: opts.content };
      history.push(message);
      savedNonces.set(opts.nonce, message);
      if (fail) { fail--; throw new Error("send failed"); }
      return message;
    },
  };
  const client = { user: { id: "bot" }, channels: { fetch: async () => channel } };
  const make = () => createRSSCheck(client, { parser: { parseURL: async () => ({ items: [item] }) },
    rssUrl: "unused", channelId: "channel" });
  return { make, sends, fetches, history, failNext: (save = false) => { fail++; saveBeforeError = save; } };
}

test("skips previous legacy notification after process restart even when on the second page", async () => {
  const others = Array.from({ length: 100 }, (_, i) => ({
    ...existing, id: String(i + 20), author: { id: "someone-else" },
  }));
  const f = fixture({ history: [existing, ...others] });
  await f.make()();
  await f.make()();
  assert.deepEqual(f.fetches, [undefined, "20", undefined, "20"]);
  assert.equal(f.sends.length, 0);
});

test("posts genuine new video once, not on overlapping ticks, repeats or restart", async () => {
  const f = fixture({ history: [{ ...existing, author: { id: "someone-else" } },
    { ...existing, id: "9", content: `ライブ予約\n${url}` }] });
  const check = f.make();
  await Promise.all([check(), check()]);
  await check();
  await f.make()();
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].content, `# きょへの新着動画！\n${url}`);
  assert.equal(f.sends[0].enforceNonce, true);
  assert.match(f.sends[0].nonce, /^[0-9a-f]{24}$/);
});

test("same video across two workers has the same Discord delivery key", async () => {
  const f = fixture();
  await Promise.all([f.make()(), f.make()()]);
  assert.equal(f.history.length, 1);
  assert.equal(f.sends[0].nonce, f.sends[1].nonce);
});

test("a failed send is retried rather than marked complete", async () => {
  const f = fixture();
  f.failNext();
  const check = f.make();
  await assert.rejects(check, /send failed/);
  await check();
  assert.equal(f.history.length, 1);
  assert.equal(f.sends[0].nonce, f.sends[1].nonce);
});

test("send that succeeded but lost its response is not repeated", async () => {
  const f = fixture();
  f.failNext(true);
  await assert.rejects(f.make()(), /send failed/);
  await f.make()();
  assert.equal(f.sends.length, 1);
});

test("does not send when it cannot verify history permissions", async () => {
  const f = fixture({ canRead: false });
  await assert.rejects(f.make()(), /履歴を読む権限/);
  assert.equal(f.sends.length, 0);
});

test("absent feed item is safe", async () => {
  const f = fixture({ item: null });
  await f.make()();
  assert.equal(f.sends.length, 0);
});
