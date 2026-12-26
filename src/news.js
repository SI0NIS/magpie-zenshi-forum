import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { TZ, ZenshiError } from "./api.js";

const MAX_FEED_BYTES = 3 * 1024 * 1024;
const FEED_TIMEOUT = 15_000;
const MAX_ARTICLE_AGE = 72 * 3600_000;
const USER_AGENT = "magpie-zenshi-forum/0.1.7";

export const NEWS_FEEDS = [
  {
    id: "ithome",
    name: "IT之家",
    label: "ITHOME",
    url: "https://www.ithome.com/rss/",
    weight: 5,
    language: "zh",
  },
  {
    id: "36kr",
    name: "36氪",
    label: "36KR",
    url: "https://www.36kr.com/feed",
    weight: 4,
    language: "zh",
  },
  {
    id: "openai",
    name: "OpenAI News",
    label: "OPENAI",
    url: "https://openai.com/news/rss.xml",
    weight: 3,
    language: "en",
  },
  {
    id: "google-ai",
    name: "Google AI",
    label: "GOOGLE AI",
    url: "https://blog.google/technology/ai/rss/",
    weight: 3,
    language: "en",
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    label: "HF",
    url: "https://huggingface.co/blog/feed.xml",
    weight: 2,
    language: "en",
  },
];

const STRONG_AI_TERMS = [
  [/\bopenai\b/iu, 10],
  [/\bchatgpt\b/iu, 10],
  [/\banthropic\b/iu, 9],
  [/\bclaude\b/iu, 9],
  [/\bgemini\b/iu, 8],
  [/\bdeepseek\b/iu, 9],
  [/\bhugging face\b/iu, 8],
  [/\bllms?\b/iu, 8],
  [/\blanguage models?\b/iu, 8],
  [/\bgenerative ai\b/iu, 9],
  [/(?:^|[^a-z])ai(?:$|[^a-z])/iu, 7],
  [/人工智能/u, 9],
  [/大模型/u, 9],
  [/语言模型/u, 8],
  [/生成式/u, 8],
  [/智能体/u, 7],
  [/深度求索/u, 8],
  [/通义|千问/u, 7],
  [/豆包|文心|混元/u, 6],
];

const SUPPORTING_AI_TERMS = [
  [/\bmachine learning\b/iu, 5],
  [/\bagentic\b/iu, 5],
  [/\brobots?\b/iu, 4],
  [/\bgpus?\b/iu, 3],
  [/机器学习/u, 5],
  [/具身智能/u, 5],
  [/机器人/u, 4],
  [/算力/u, 3],
  [/芯片/u, 2],
];

const ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["ndash", "–"],
  ["mdash", "—"],
  ["hellip", "…"],
  ["middot", "·"],
  ["rsquo", "’"],
  ["lsquo", "‘"],
  ["ldquo", "“"],
  ["rdquo", "”"],
]);

export function decodeEntities(value) {
  return String(value ?? "").replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,15}));/giu,
    (whole, decimal, hexadecimal, named) => {
      if (decimal || hexadecimal) {
        const code = Number.parseInt(decimal || hexadecimal, decimal ? 10 : 16);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return " ";
        try {
          return String.fromCodePoint(code);
        } catch {
          return " ";
        }
      }
      return ENTITIES.get(String(named).toLowerCase()) ?? whole;
    },
  );
}

export function cleanText(value) {
  let text = String(value ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/giu, "$1")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu, " ");
  // Decode before stripping tags so encoded markup cannot survive the strip.
  text = decodeEntities(text);
  text = text
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<[^>]+>/gu, " ")
    .replace(/\r/gu, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replace(/[\u200b-\u200f\u2060\ufeff]/gu, "")
    .replace(/[ \t\f\v]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return decodeEntities(text);
}

const ATTRIBUTION_SOURCE_NAMES = [
  "IT之家",
  "36氪",
  "新浪科技",
  "网易科技",
  "腾讯科技",
  "凤凰网科技",
  "澎湃新闻",
  "界面新闻",
  "财联社",
  "每日经济新闻",
  "金融界",
  "极客公园",
  "品玩",
  "爱范儿",
  "快科技",
  "cnBeta",
  "雷锋网",
  "机器之心",
  "量子位",
];

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function attributionAlternatives(source) {
  const names = new Set(
    [
      source,
      ...NEWS_FEEDS.flatMap((feed) => [feed.name, feed.label]),
      ...ATTRIBUTION_SOURCE_NAMES,
    ]
      .map((name) => cleanText(name))
      .filter(Boolean),
  );
  return [...names]
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join("|");
}

function stripLeadingAttribution(value, source) {
  const alternatives = attributionAlternatives(source);
  if (!alternatives) return value;
  return value.replace(
    new RegExp(
      `^\\s*(?:据\\s*)?(?:${alternatives})\\s*(?:(?:\\d{1,2}\\s*月\\s*\\d{1,2}\\s*日|\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2})\\s*)?(?:消息|讯|报道|称|表示)?\\s*[，,：:]\\s*`,
      "iu",
    ),
    "",
  );
}

export function sanitizeNewsText(value, { source = "" } = {}) {
  let text = stripLeadingAttribution(cleanText(value), source);
  const alternatives = attributionAlternatives(source);
  if (alternatives) {
    text = text
      .replace(
        new RegExp(
          `(?:据|来自)\\s*(?:${alternatives})(?:\\s*(?:报道|消息|讯|称|表示|获悉))?\\s*[，,：:]?`,
          "giu",
        ),
        "",
      )
      .replace(
        new RegExp(
          `(?:本文|该文|文章)\\s*(?:来自|转自|转载自|来源)\\s*(?:${alternatives})[^。！？\\n]*(?:[。！？]|$)`,
          "giu",
        ),
        "",
      );
  }
  text = text
    .replace(
      /!\[([^\]]*)\]\((?:https?:\/\/|www\.)[^)]*\)/giu,
      "$1",
    )
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.)[^)]*\)/giu, "$1")
    .replace(/(?:https?:\/\/|www\.)[^\s<>"'，。；！？）)\]]+/giu, " ")
    .replace(
      /(?:消息来源|内容来源|图文来源|文章来源|原文链接|原文地址|来源|出处|source|via|image credits?|photo)\s*[：:]\s*(?:[^\n。！？]+)(?:[。！？]|$)/giu,
      "",
    )
    .replace(
      /(?:阅读原文|查看原文|点击查看原文|更多详情请见原文|本文转载自[^。！？\n]*)/giu,
      "",
    )
    .replace(/[（(]\s*[）)]/gu, "")
    .replace(/\s+([，。；！？,.!?])/gu, "$1")
    .replace(/([，。；！？])\1+/gu, "$1")
    .replace(/\s{2,}/gu, " ");
  return cleanText(text).replace(/^[，。；！？,.!?：:\s]+/gu, "").trim();
}

function xmlTag(block, names) {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const match = block.match(
      new RegExp(
        `<${escaped}\\b[^>]*>([\\s\\S]*?)</${escaped}>`,
        "iu",
      ),
    );
    if (match?.[1]) return match[1];
  }
  return "";
}

function xmlAttr(block, tagName, attribute) {
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const escapedAttr = attribute.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const tag = block.match(
    new RegExp(
      `<${escapedTag}\\b[^>]*\\b${escapedAttr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')[^>]*>`,
      "iu",
    ),
  );
  return tag?.[1] ?? tag?.[2] ?? "";
}

function safeArticleURL(value, base) {
  const text = decodeEntities(String(value ?? "").trim());
  if (!text) return "";
  try {
    const url = new URL(text, base);
    if (
      !/^https?:$/u.test(url.protocol) ||
      url.username ||
      url.password
    )
      return "";
    return url.href;
  } catch {
    return "";
  }
}

function articleSource(article) {
  const href = safeArticleURL(article?.url);
  if (!href || href.length > 600 || /[\[\]()`\\]/u.test(href)) return;
  const { origin } = new URL(href);
  const feed = NEWS_FEEDS.find(
    (entry) =>
      new URL(entry.url).origin === origin ||
      (entry.id === "36kr" && origin === "https://36kr.com"),
  );
  if (feed && (!article.sourceId || article.sourceId === feed.id))
    return { name: feed.name, href };
}

function linkFrom(block, base) {
  const href = xmlAttr(block, "link", "href");
  if (href) return safeArticleURL(href, base);
  return safeArticleURL(cleanText(xmlTag(block, ["link"])), base);
}

function parseDate(block) {
  const raw = cleanText(
    xmlTag(block, ["pubDate", "published", "updated", "dc:date"]),
  );
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseFeed(xml, feed, now = Date.now()) {
  const document = String(xml ?? "");
  let blocks = [...document.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/giu)]
    .map((match) => match[1]);
  if (!blocks.length) {
    blocks = [...document.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/giu)]
      .map((match) => match[1]);
  }

  const articles = [];
  for (const block of blocks) {
    const title = cleanText(xmlTag(block, ["title"]));
    const summary = cleanText(
      xmlTag(block, [
        "description",
        "summary",
        "content:encoded",
        "content",
      ]),
    ).slice(0, 2400);
    const url = linkFrom(block, feed.url);
    const publishedAt = parseDate(block);
    if (!title || !url || publishedAt === undefined) continue;
    if (publishedAt > now + 12 * 3600_000) continue;
    articles.push({
      sourceId: feed.id,
      source: feed.name,
      sourceLabel: feed.label,
      language: feed.language ?? "und",
      feedWeight: Number(feed.weight ?? 0),
      title: [...title].slice(0, 180).join(""),
      summary,
      url,
      publishedAt,
    });
  }
  return articles;
}

function relevance(article) {
  const title = String(article?.title ?? "");
  const summary = String(article?.summary ?? "");
  let titleStrong = 0;
  let summaryStrong = 0;
  let titleSupporting = 0;
  let summarySupporting = 0;
  for (const [pattern, weight] of STRONG_AI_TERMS) {
    if (pattern.test(title)) titleStrong += weight;
    else if (pattern.test(summary)) summaryStrong += weight;
  }
  for (const [pattern, weight] of SUPPORTING_AI_TERMS) {
    if (pattern.test(title)) titleSupporting += weight;
    else if (pattern.test(summary)) summarySupporting += weight;
  }
  if (!titleStrong && !summaryStrong && titleSupporting + summarySupporting < 6)
    return 0;
  return (
    titleStrong * 3 +
    summaryStrong +
    titleSupporting * 2 +
    summarySupporting
  );
}

function articleIdentity(article) {
  return safeArticleURL(article?.url) || cleanText(article?.title);
}

export function chooseArticle(
  articles,
  now = Date.now(),
  { excludeUrls = [] } = {},
) {
  const excluded = new Set(
    (Array.isArray(excludeUrls) ? excludeUrls : [])
      .map((value) => safeArticleURL(value))
      .filter(Boolean),
  );
  const seen = new Set();
  const ranked = [];
  for (const article of Array.isArray(articles) ? articles : []) {
    const publishedAt = Number(article?.publishedAt);
    const age = now - publishedAt;
    if (
      !safeArticleURL(article?.url) ||
      !cleanText(article?.title) ||
      !Number.isFinite(publishedAt) ||
      age < -12 * 3600_000 ||
      age > MAX_ARTICLE_AGE
    )
      continue;
    const identity = articleIdentity(article);
    const duplicateKey = cleanText(article.title).toLowerCase();
    if (!identity || excluded.has(identity) || seen.has(duplicateKey)) continue;
    const score = relevance(article);
    if (score <= 0) continue;
    seen.add(duplicateKey);
    const freshness = Math.max(0, 1 - Math.max(0, age) / MAX_ARTICLE_AGE);
    const summaryLength = Math.min(
      12,
      [...cleanText(article.summary)].length / 30,
    );
    ranked.push({
      article,
      score:
        score * 10 +
        freshness * 8 +
        Number(article.feedWeight ?? 0) +
        summaryLength,
    });
  }
  ranked.sort((left, right) => right.score - left.score);
  return ranked[0]?.article;
}

function dateParts(timestamp) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: TZ,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(timestamp);
  const value = (type) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    year: value("year"),
    month: value("month"),
    day: value("day"),
  };
}

function cutAtSentence(text, limit) {
  const chars = [...cleanText(text)];
  if (chars.length <= limit) return chars.join("");
  const candidate = chars.slice(0, limit).join("");
  const punctuation = Math.max(
    candidate.lastIndexOf("。"),
    candidate.lastIndexOf("！"),
    candidate.lastIndexOf("？"),
    candidate.lastIndexOf(". "),
  );
  const end = punctuation >= Math.floor(limit * 0.55) ? punctuation + 1 : limit;
  return `${candidate.slice(0, end).trim()}…`;
}

export function composePost(article) {
  const title = sanitizeNewsText(article?.title, {
    source: article?.source,
  }).slice(0, 180);
  if (!title) throw new ZenshiError("新闻源未返回可用标题，未发帖");
  const publishedAt = Number(article?.publishedAt);
  const source = articleSource(article);
  if (!source || !Number.isFinite(publishedAt))
    throw new ZenshiError("新闻来源链接或发布日期无效，未发帖");

  const { month, day } = dateParts(publishedAt);
  const summary =
    cutAtSentence(
      sanitizeNewsText(article?.summary, { source: article?.source }),
      170,
    ) ||
    "这条资讯介绍了近期人工智能领域的一项重要更新，具体功能、开放范围和实际效果仍可能随部署情况变化。";
  const blocks = [
    `【AI 每日资讯｜${month}月${day}日】${title}`,
    summary,
    "#AI资讯",
  ];
  let content = blocks.join("\n\n");
  if ([...cleanText(content)].length < 100)
    content +=
      "\n\n这条更新反映出人工智能产品、开发者工具和基础设施仍在持续变化，读者可结合自身使用场景评估实际影响。";
  if ((content.match(/[\p{Script=Han}]/gu) ?? []).length < 100) {
    content +=
      "\n\n这条更新反映了生成式人工智能产品、开发者工具和基础设施仍在持续变化。实际采用前，建议核对版本、开放范围、区域限制、费用和数据处理方式，并根据自身的数据安全与成本要求进行小范围验证，避免仅凭标题直接替换现有生产流程。本内容不构成投资、采购或合规建议。";
  }
  const footer = `\n\n来源：${source.name}\n原文：${source.href}\n生成方式：程序自动整理 RSS 摘要并生成配图。`;
  const body = content.replace(/[\[\]<>`\\]/gu, " ");
  return [...body].slice(0, 1400 - [...footer].length).join("") + footer;
}

const FONT = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
  "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01111", "10000", "10000", "10111", "10001", "10001", "01111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
};

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, crc]);
}

function setPixel(pixels, width, height, x, y, color) {
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const index = (y * width + x) * 4;
  pixels[index] = color[0];
  pixels[index + 1] = color[1];
  pixels[index + 2] = color[2];
  pixels[index + 3] = color[3] ?? 255;
}

function fillRect(pixels, width, height, x, y, rectWidth, rectHeight, color) {
  for (let row = 0; row < rectHeight; row += 1) {
    for (let column = 0; column < rectWidth; column += 1)
      setPixel(pixels, width, height, x + column, y + row, color);
  }
}

function drawText(pixels, width, height, text, startX, startY, scale, color) {
  let x = startX;
  for (const rawCharacter of String(text).toUpperCase()) {
    const character = FONT[rawCharacter] ? rawCharacter : " ";
    const glyph = FONT[character];
    for (let row = 0; row < glyph.length; row += 1) {
      for (let column = 0; column < glyph[row].length; column += 1) {
        if (glyph[row][column] !== "1") continue;
        fillRect(
          pixels,
          width,
          height,
          x + column * scale,
          startY + row * scale,
          scale,
          scale,
          color,
        );
      }
    }
    x += 6 * scale;
  }
}

export function createFallbackImage(
  timestamp = Date.now(),
  { seedText = "" } = {},
) {
  const width = 1200;
  const height = 630;
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const glow = Math.max(0, 1 - Math.hypot(x - 930, y - 130) / 520);
      const index = (y * width + x) * 4;
      pixels[index] = Math.round(7 + 18 * (y / height) + 12 * glow);
      pixels[index + 1] = Math.round(20 + 62 * (x / width) + 45 * glow);
      pixels[index + 2] = Math.round(36 + 58 * (y / height) + 30 * glow);
      pixels[index + 3] = 255;
    }
  }

  const seed =
    Number.parseInt(
      createHash("sha256")
        .update(`${Math.trunc(timestamp / 86_400_000)}:${seedText}`)
        .digest("hex")
        .slice(0, 8),
      16,
    ) || 1;
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const nodes = Array.from({ length: 20 }, () => ({
    x: Math.round(670 + random() * 470),
    y: Math.round(70 + random() * 480),
  }));
  for (let index = 0; index < nodes.length; index += 1) {
    const from = nodes[index];
    const to = nodes[(index * 7 + 5) % nodes.length];
    const steps = Math.max(
      1,
      Math.abs(to.x - from.x),
      Math.abs(to.y - from.y),
    );
    for (let step = 0; step <= steps; step += 1) {
      const x = Math.round(from.x + ((to.x - from.x) * step) / steps);
      const y = Math.round(from.y + ((to.y - from.y) * step) / steps);
      setPixel(pixels, width, height, x, y, [53, 186, 174, 255]);
    }
  }
  for (const node of nodes) {
    for (let dy = -5; dy <= 5; dy += 1) {
      for (let dx = -5; dx <= 5; dx += 1) {
        if (dx * dx + dy * dy <= 25)
          setPixel(pixels, width, height, node.x + dx, node.y + dy, [
            125,
            242,
            219,
            255,
          ]);
      }
    }
  }

  fillRect(pixels, width, height, 82, 118, 9, 292, [86, 224, 190, 255]);
  drawText(
    pixels,
    width,
    height,
    "AI DAILY",
    122,
    128,
    11,
    [242, 250, 247, 255],
  );
  const parts = dateParts(timestamp);
  const date = `${parts.year}-${parts.month.padStart(2, "0")}-${parts.day.padStart(2, "0")}`;
  drawText(
    pixels,
    width,
    height,
    date,
    126,
    252,
    5,
    [151, 222, 212, 255],
  );
  drawText(
    pixels,
    width,
    height,
    "PUBLIC AI NEWS",
    126,
    360,
    3,
    [174, 205, 212, 255],
  );
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    pixels.copy(raw, row + 1, y * width * 4, (y + 1) * width * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function readLimited(response, limit, label) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit)
    throw new ZenshiError(`${label}超过大小限制`);
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > limit) throw new ZenshiError(`${label}超过大小限制`);
    return bytes;
  }
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new ZenshiError(`${label}超过大小限制`);
      chunks.push(value);
    }
  } finally {
    if (total > limit) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function fetchFeed(fetchImpl, feed, now, { signal } = {}) {
  const timeout = AbortSignal.timeout(FEED_TIMEOUT);
  const response = await fetchImpl(feed.url, {
    headers: {
      Accept:
        "application/rss+xml, application/atom+xml, application/xml, text/xml",
      "User-Agent": USER_AGENT,
    },
    redirect: "follow",
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok)
    throw new ZenshiError(`${feed.name} RSS 返回 HTTP ${response.status}`);
  const bytes = await readLimited(response, MAX_FEED_BYTES, `${feed.name} RSS`);
  return parseFeed(new TextDecoder().decode(bytes), feed, now);
}

export function createNewsService({
  fetch: fetchImpl = globalThis.fetch,
  now = Date.now,
  feeds = NEWS_FEEDS,
} = {}) {
  return {
    async latest({ signal, excludeUrls = [] } = {}) {
      const timestamp = now();
      const results = await Promise.allSettled(
        feeds.map((feed) =>
          fetchFeed(fetchImpl, feed, timestamp, { signal }),
        ),
      );
      if (signal?.aborted) throw new ZenshiError("AI 资讯读取已取消");
      const articles = results.flatMap((result) =>
        result.status === "fulfilled" ? result.value : [],
      );
      const article = chooseArticle(articles.filter(articleSource), timestamp, {
        excludeUrls,
      });
      if (!article)
        throw new ZenshiError(
          "公开 RSS 在最近 72 小时内没有找到可用 AI 资讯，未发帖",
        );
      return {
        article,
        content: composePost(article),
        image: {
          bytes: createFallbackImage(timestamp, {
            seedText: articleIdentity(article),
          }),
          contentType: "image/png",
          filename: "ai-daily-card.png",
          source: "generated-card",
        },
      };
    },
  };
}
