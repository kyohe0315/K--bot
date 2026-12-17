const Parser = require("rss-parser");
const { createHash } = require("node:crypto");

const PREFIX = "# きょへの新着動画！\n";
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

function videoIdFromLink(link) {
  try {
    const url = new URL(link.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const id = url.hostname === "youtu.be" ? url.pathname.slice(1)
      : ["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname)
        ? url.pathname === "/watch" ? url.searchParams.get("v")
          : /^\/(?:shorts|live)\/([^/]+)\/?$/.exec(url.pathname)?.[1]
        : null;
    return /^[\w-]{11}$/.test(id ?? "") ? id : null;
  } catch {
    return null;
  }
}

async function alreadyPosted(channel, botId, videoId, earliest) {
  let before;
  for (let page = 0; page < MAX_PAGES; page++) {
    const messages = [...(await channel.messages.fetch({
      limit: PAGE_SIZE, cache: false, ...(before ? { before } : {}),
    })).values()];
    if (messages.some(message =>
      message.author?.id === botId && message.content?.startsWith(PREFIX)
      && videoIdFromLink(message.content.slice(PREFIX.length)) === videoId
    )) return true;
    if (messages.length < PAGE_SIZE || messages.some(message => message.createdTimestamp < earliest)) {
      return false;
    }
    before = messages.reduce((oldest, message) =>
      BigInt(message.id) < BigInt(oldest) ? message.id : oldest, messages[0].id);
  }
  throw new Error("YouTube通知履歴を確認できる上限に達したため投稿を保留");
}

function createRSSCheck(client, { parser, rssUrl, channelId }) {
  let busy = false;
  let confirmedVideoId = null;

  return async function check() {
    if (busy) return;
    busy = true;
    try {
      const latest = (await parser.parseURL(rssUrl)).items?.[0];
      const videoId = videoIdFromLink(latest?.link);
      if (!videoId || videoId === confirmedVideoId) return;

      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased() || !channel.permissionsFor?.(client.user)?.has("ReadMessageHistory")) {
        throw new Error("YouTube通知先のメッセージ履歴を読む権限が必要");
      }

      const publishedAt = Date.parse(latest.pubDate || latest.isoDate || "");
      const earliest = Number.isFinite(publishedAt) ? publishedAt - 60 * 60 * 1000 : 0;
      if (await alreadyPosted(channel, client.user.id, videoId, earliest)) {
        confirmedVideoId = videoId;
        console.info("YouTube RSS: 通知済みの動画をスキップ", videoId);
        return;
      }

      // The same delivery key also covers simultaneous requests across deploys.
      const nonce = createHash("sha256").update(`youtube-rss:${channelId}:${videoId}`).digest("hex").slice(0, 24);
      await channel.send({
        content: `${PREFIX}${latest.link}`,
        nonce,
        enforceNonce: true,
      });
      confirmedVideoId = videoId;
      console.info("YouTube RSS: 新着動画を通知", videoId);
    } finally {
      busy = false;
    }
  };
}

function setupRSSWatcher(client) {
  if (!process.env.RSS_URL || !process.env.YOUTUBE_NOTIFY_CHANNEL_ID) return;
  const check = createRSSCheck(client, {
    parser: new Parser({ timeout: 15000 }),
    rssUrl: process.env.RSS_URL,
    channelId: process.env.YOUTUBE_NOTIFY_CHANNEL_ID,
  });
  const tick = () => check().catch(err => console.error("RSSチェック失敗:", err.message));
  void tick();
  setInterval(tick, 5 * 60 * 1000);
}

module.exports = setupRSSWatcher;
module.exports.createRSSCheck = createRSSCheck;
