/**
 * 宿主半体的离线测试：不联网、不碰 ~/.dsh、不启动 HTTP 服务。
 * 覆盖纯函数（解析/去重/截断/筛选解析/配置校验/Markdown）+ 运行时集成（假 curl + 假 llm）+ 5 条路由。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as news from '../index.js';

// ---------------------------------------------------------------------------
// 基础夹具
// ---------------------------------------------------------------------------

const NOW = new Date(2026, 10, 3, 9, 0, 0); // 本地 2026-11-03 09:00
const TODAY = news.localDateString(NOW);

const RSS_A = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Feed A</title>
    <item>
      <title><![CDATA[OpenAI 发布新模型 &amp; 新基准]]></title>
      <link>https://a.example/posts/1?utm_source=rss&amp;utm_medium=feed</link>
      <description><![CDATA[<p>第一段 <b>正文</b>，<a href="https://a.example">链接</a>。</p>]]></description>
      <pubDate>Sat, 03 Oct 2026 08:00:00 +0800</pubDate>
    </item>
    <item>
      <title>Second story</title>
      <link>https://a.example/posts/2</link>
      <guid isPermaLink="false">https://a.example/posts/2</guid>
      <description>Plain second story</description>
      <dc:date>2026-10-02T09:00:00Z</dc:date>
    </item>
  </channel>
</rss>`;

const ATOM_B = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Feed B</title>
  <link rel="self" href="https://b.example/atom.xml"/>
  <entry>
    <title>Atom one</title>
    <link rel="alternate" type="text/html" href="https://b.example/one"/>
    <updated>2026-10-04T10:00:00Z</updated>
    <summary type="html">Atom &lt;b&gt;summary&lt;/b&gt; one</summary>
  </entry>
  <entry>
    <title type="html">Atom two</title>
    <link href="https://b.example/two"/>
    <published>2026-10-01T10:00:00Z</published>
    <content type="html">&lt;p&gt;Body two&lt;/p&gt;</content>
  </entry>
</feed>`;

const EMPTY_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:arxiv="http://arxiv.org/schemas/atom"><channel><title>arXiv cs.AI</title></channel></rss>`;

function makeFeed(count, prefix = 'https://many.example/posts') {
  const items = Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    const day = String(28 - (index % 20)).padStart(2, '0');
    return `<item><title>Story ${n} about AI</title><link>${prefix}/${n}</link><description>Body ${n}</description><pubDate>2026-09-${day}T08:00:00Z</pubDate></item>`;
  }).join('');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Many</title>${items}</channel></rss>`;
}

function rssWithItems(items) {
  return '<rss><channel>' + items.map(({ title, url, excerpt = '', publishedAt = '' }) =>
    `<item><title><![CDATA[${title}]]></title><link>${url}</link><description><![CDATA[${excerpt}]]></description><pubDate>${publishedAt}</pubDate></item>`,
  ).join('') + '</channel></rss>';
}

const ANTHROPIC_HTML = `<!DOCTYPE html><html lang="en"><body>
  <article class="tile-a">
    <header><p><a class="cat" href="/news/announcements">Announcements</a></p><time>Oct 18, 2026</time></header>
    <a class="media" href="/news/public-benefit-fund"><img alt="Investing in the public benefit" src="x.jpg"></a>
    <a class="tileLink" href="/news/public-benefit-fund"><h3>Investing in the public benefit</h3><p>We are committing a portion of shares.</p></a>
  </article>
  <article class="tile-b">
    <header><p><a class="cat" href="/news/product">Product</a></p><time datetime="2026-10-01T09:30:00Z">Oct 1, 2026</time></header>
    <a class="media" href="/news/new-model"><img alt="Introducing a new model"></a>
    <a class="tileLink" href="/news/new-model"><h2>Introducing a new model</h2><p>It is faster and cheaper.</p></a>
  </article>
</body></html>`;

function makeCurl(routes = {}) {
  const calls = [];
  const execCurl = async (url, options = {}) => {
    calls.push({ url, proxy: options.proxy ?? '', timeoutMs: options.timeoutMs });
    const handler = routes[url];
    if (handler === undefined) return { ok: false, status: 404, body: '', error: 'HTTP 404（地址不存在）' };
    if (typeof handler === 'function') return handler(options);
    return { ok: true, status: 200, body: handler, error: '' };
  };
  execCurl.calls = calls;
  return execCurl;
}

function filterJson(prompt, decide = (index) => index <= 2) {
  const count = Number(/共 (\d+) 条/.exec(prompt)?.[1] ?? 0);
  const list = Array.from({ length: count }, (_, index) => {
    const i = index + 1;
    return {
      i,
      keep: decide(i),
      category: i % 2 === 1 ? '模型与评测' : '开源与生态',
      reason: decide(i) ? '与用户的兴趣点直接相关' : '信息量不足，属于重复报道',
    };
  });
  return JSON.stringify(list);
}

function makeLlm(options = {}) {
  const calls = [];
  const llm = {
    calls,
    stream(request) {
      calls.push(request);
      const isSummary = String(request.system ?? '').startsWith('你是中文科技编辑');
      const prompt = request.messages?.[0]?.content?.[0]?.text ?? '';
      async function* generate() {
        if (isSummary) {
          const summary = typeof options.summary === 'function' ? options.summary(prompt) : options.summary;
          yield { type: 'text-delta', text: summary ?? '这是测试摘要。第一条事实。第二条影响。' };
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        if (typeof options.filter === 'function') {
          const custom = await options.filter(prompt, calls.length);
          if (custom && custom.__chunks) {
            for (const chunk of custom.__chunks) yield chunk;
            return;
          }
          yield { type: 'text-delta', text: String(custom) };
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        yield { type: 'text-delta', text: filterJson(prompt) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
      return generate();
    },
  };
  llm.summaryCalls = () => calls.filter((call) => String(call.system ?? '').startsWith('你是中文科技编辑'));
  llm.filterCalls = () => calls.filter((call) => !String(call.system ?? '').startsWith('你是中文科技编辑'));
  return llm;
}

function makeFakeCtx(services = {}) {
  const routes = [];
  const prompts = [];
  const effects = [];
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const server = {
    register(route) {
      routes.push(route);
      return () => {
        route.disposed = true;
      };
    },
  };
  const promptService = {
    section(spec) {
      prompts.push(spec);
      return () => {
        spec.disposed = true;
      };
    },
  };
  const resolved = { webServer: server, systemPrompt: promptService, ...services };
  const get = (name) => resolved[name];
  const effect = (fn, label) => {
    const dispose = fn();
    effects.push({ label, dispose });
    return dispose;
  };
  const inject = (names, callback) => {
    const sub = { logger: () => logger, get, effect, inject, routes, prompts, effects };
    for (const name of names) sub[name] = resolved[name];
    return callback(sub);
  };
  return { logger: () => logger, get, effect, inject, routes, prompts, effects, services: resolved };
}

function makeReq({ method = 'GET', url = '/', headers = {}, body, remoteAddress = '127.0.0.1' } = {}) {
  const request = { method, url, headers, body, socket: { remoteAddress } };
  request[Symbol.asyncIterator] = async function* iterator() {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    if (text) yield Buffer.from(text);
  };
  return request;
}

function makeRes() {
  return {
    status: 0,
    headers: undefined,
    body: '',
    writableEnded: false,
    headersSent: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    setHeader() {},
    end(payload) {
      this.body = payload ?? '';
      this.writableEnded = true;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

async function callRoute(ctx, routePath, options = {}) {
  const route = ctx.routes.find((entry) => entry.path === routePath);
  assert.ok(route, `路由 ${routePath} 没有注册`);
  const request = makeReq({ url: routePath, ...options });
  const response = makeRes();
  await route.handler(request, response);
  return { response, json: JSON.parse(response.body) };
}

async function makeRuntime(t, options = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-news-test-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const ctx = options.ctx ?? makeFakeCtx(options.services ?? {});
  const runtime = news.createRuntime({
    ctx,
    root,
    execCurl: options.execCurl ?? makeCurl(),
    probeProxy: options.probeProxy ?? (async () => null),
    now: options.now ?? (() => NOW),
  });
  if (options.config) {
    await fsp.writeFile(path.join(root, 'config.json'), JSON.stringify(options.config, null, 2));
  }
  return { root, ctx, runtime };
}

function smallConfig(patch = {}) {
  const base = news.defaultConfig();
  return {
    ...base,
    // 测试默认关掉探索位与时效/重复过滤（夹具用的是固定旧日期），需要它的用例显式打开
    exploreRatio: 0,
    maxAgeDays: 0,
    repeatWindowDays: 0,
    quotaWatch: { enabled: false },
    model: { provider: 'test-provider', model: 'test-model' },
    sources: [
      { id: 'feed-a', name: 'Feed A', type: 'rss', url: 'https://a.example/rss', category: '媒体', enabled: true },
      { id: 'feed-b', name: 'Feed B', type: 'rss', url: 'https://b.example/atom', category: '官方', enabled: true },
      { id: 'broken', name: 'Broken', type: 'rss', url: 'https://broken.example/rss', category: '社区', enabled: true },
    ],
    ...patch,
  };
}

function defaultCurl() {
  return makeCurl({
    'https://a.example/rss': RSS_A,
    'https://b.example/atom': ATOM_B,
    'https://broken.example/rss': () => ({ ok: false, status: 0, body: '', error: 'curl 7：连接失败（可能被墙、被限流，或需要代理）' }),
  });
}

// ---------------------------------------------------------------------------
// 默认配置
// ---------------------------------------------------------------------------

test('defaultConfig: 18 个源、默认开关与兴趣画像符合产品约定', () => {
  const config = news.defaultConfig();
  assert.equal(config.enabled, true);
  assert.equal(config.dailyTime, '08:00');
  assert.equal(config.announceToAgent, true);
  assert.equal(config.maxCandidates, 80);
  assert.equal(config.maxItems, 25);
  assert.equal(config.proxy, '');
  assert.equal(config.rsshubBase, 'http://127.0.0.1:1200');
  assert.deepEqual(config.model, { provider: '', model: '' });
  assert.equal(config.sources.length, 18);
  assert.match(config.interests, /我在跟踪 AI 领域的进展/);
  assert.match(config.interests, /不要保留/);

  const byId = Object.fromEntries(config.sources.map((source) => [source.id, source]));
  for (const id of [
    'openai-news',
    'anthropic-news',
    'deepmind',
    'google-ai',
    'hf-blog',
    'verge-ai',
    'techcrunch-ai',
    'google-news-ai',
    'hn-front',
    'arxiv-cs-ai',
    'claude-code-releases',
    'ifanr',
    'sspai',
    'qbitai',
  ]) {
    assert.equal(byId[id].enabled, true, `${id} 应默认启用`);
  }
  for (const id of ['reddit-localllama', 'bilibili-up', 'youtube-ch', 'synced-review']) {
    assert.equal(byId[id].enabled, false, `${id} 应默认关闭`);
  }
  assert.match(byId['google-news-ai'].url, /^OpenAI OR Anthropic OR 大模型 OR 生成式AI/);
  assert.match(byId['google-news-ai'].url, /Apple Intelligence/);
  assert.equal(byId['anthropic-news'].type, 'anthropic-html');
});

// ---------------------------------------------------------------------------
// 源适配
// ---------------------------------------------------------------------------

test('resolveSourceUrl: 六种 type 都能解析出真实地址', () => {
  const config = { rsshubBase: 'http://127.0.0.1:1200/' };

  assert.equal(news.resolveSourceUrl({ type: 'rss', url: 'https://x.example/feed' }, config).url, 'https://x.example/feed');

  const google = news.resolveSourceUrl({ type: 'google-news', url: 'OpenAI OR Anthropic' }, config);
  assert.match(google.url, /^https:\/\/news\.google\.com\/rss\/search\?q=OpenAI%20OR%20Anthropic&hl=zh-CN&gl=CN&ceid=CN:zh-Hans$/);

  assert.equal(news.resolveSourceUrl({ type: 'reddit', url: 'r/LocalLLaMA' }, config).url, 'https://www.reddit.com/r/LocalLLaMA/.rss');
  assert.equal(
    news.resolveSourceUrl({ type: 'reddit', url: 'https://www.reddit.com/r/MachineLearning/' }, config).url,
    'https://www.reddit.com/r/MachineLearning/.rss',
  );

  assert.equal(
    news.resolveSourceUrl({ type: 'youtube', url: 'UCabcdefghijklmnopqrstuv' }, config).url,
    'http://127.0.0.1:1200/youtube/channel/UCabcdefghijklmnopqrstuv',
  );
  assert.equal(
    news.resolveSourceUrl({ type: 'bilibili', url: 'https://space.bilibili.com/123456' }, config).url,
    'http://127.0.0.1:1200/bilibili/user/video/123456',
  );
  assert.equal(news.resolveSourceUrl({ type: 'anthropic-html', url: 'news' }, config).url, 'https://www.anthropic.com/news');

  assert.match(news.resolveSourceUrl({ type: 'youtube', url: 'UCx' }, { rsshubBase: '' }).error, /rsshubBase/);
  assert.match(news.resolveSourceUrl({ type: 'bilibili', url: '1' }, { rsshubBase: '' }).error, /rsshubBase/);
  assert.match(news.resolveSourceUrl({ type: 'rss', url: 'ftp://x' }, config).error, /http/);
  assert.match(news.resolveSourceUrl({ type: 'nope', url: 'x' }, config).error, /不支持/);
});

test('parseFeed: RSS 2.0 处理 CDATA / 实体 / pubDate / guid 兜底', () => {
  const items = news.parseFeed(RSS_A);
  assert.equal(items.length, 2);

  assert.equal(items[0].title, 'OpenAI 发布新模型 & 新基准');
  assert.equal(items[0].url, 'https://a.example/posts/1?utm_source=rss&utm_medium=feed');
  assert.equal(items[0].excerpt, '第一段 正文，链接。');
  assert.equal(items[0].publishedAt, '2026-10-03T00:00:00.000Z');

  assert.equal(items[1].url, 'https://a.example/posts/2');
  assert.equal(items[1].publishedAt, '2026-10-02T09:00:00.000Z');
});

test('parseFeed: Atom 用 <link href>（跳过 self），时间取 updated/published', () => {
  const items = news.parseFeed(ATOM_B);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Atom one');
  assert.equal(items[0].url, 'https://b.example/one');
  assert.equal(items[0].excerpt, 'Atom summary one');
  assert.equal(items[0].publishedAt, '2026-10-04T10:00:00.000Z');
  assert.equal(items[1].url, 'https://b.example/two');
  assert.equal(items[1].publishedAt, '2026-10-01T10:00:00.000Z');
});

test('parseFeed: 没有 link 时用 guid/id；标题或链接缺失的条目跳过', () => {
  const xml = `<rss><channel>
    <item><title>By guid</title><guid>https://g.example/1</guid></item>
    <item><title>No url</title></item>
    <item><link>https://nope.example/1</link></item>
  </channel></rss>`;
  const items = news.parseFeed(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, 'https://g.example/1');
});

test('parseFeed: 摘要去 HTML 且截断到 400 字符以内', () => {
  const long = `<p>${'长'.repeat(900)}</p>`;
  const items = news.parseFeed(
    `<rss><channel><item><title>T</title><link>https://x.example/1</link><description><![CDATA[${long}]]></description></item></channel></rss>`,
  );
  assert.equal(items.length, 1);
  assert.ok(items[0].excerpt.length <= 400);
  assert.ok(items[0].excerpt.endsWith('…'));
  assert.equal(items[0].feedBody, undefined);
});

test('parseFeed: Atom 文本保留技术符号，外链、导航列表、短摘录和二进制内容不能充当正文', () => {
  const atom = (content) => news.parseFeed(`<feed><entry><title>Cost &lt; 8 ms</title><link href="https://lab.example/report"/>${content}</entry></feed>`)[0];
  const measurement = 'Latency was &lt; 8 ms while throughput was &gt; 200 requests per second. The &lt;tool_call&gt; marker identifies the measured interval. ';
  for (const attributes of ['', ' type="text"', ' type="text/plain; charset=utf-8"']) {
    const item = atom(`<content${attributes}>${measurement.repeat(2)}</content>`);
    assert.equal(item.title, 'Cost < 8 ms');
    assert.match(item.feedBody, /Latency was < 8 ms while throughput was > 200/);
    assert.match(item.feedBody, /<tool_call>/);
  }
  assert.match(atom(`<content type="xhtml"><div><p>${measurement.repeat(2)}</p></div></content>`).feedBody, /throughput was > 200/);
  const navigation = '<a href="/previous">Other articles from the research team</a> '.repeat(100);
  for (const content of [
    '<content type="html">&lt;nav&gt;' + 'menu '.repeat(700) + '&lt;/nav&gt;</content>',
    `<content type="html"><![CDATA[<h2>Related stories</h2>${navigation}]]></content>`,
    '<content type="text">https://lab.example/article</content>',
    '<content type="html">&lt;p&gt;Read the release notes.&lt;/p&gt;</content>',
    `<content src="https://cdn.example/file" type="text">${measurement.repeat(2)}</content>`,
    `<content type="application/octet-stream">${'a'.repeat(3000)}</content>`,
  ]) assert.equal(atom(content).feedBody, undefined);
});

test('parseFeed: 超长论文摘要在正常和紧凑模式都保留结尾，筛选摘录维持原有上限', () => {
  const url = 'https://arxiv.org/abs/2601.00001';
  const abstract = 'We tested inference costs across four hardware generations. '.repeat(60) + 'Overall accuracy rose by 16 points.';
  const [item] = news.parseFeed(rssWithItems([{ title: 'Cost analysis', url, excerpt: abstract }]));
  assert.equal(item.excerpt.length, 400);
  assert.equal(item.feedAbstract.length, 1600);
  assert.ok(item.feedAbstract.startsWith('We tested'));
  assert.ok(item.feedAbstract.endsWith('Overall accuracy rose by 16 points.'));
  assert.doesNotMatch(news.buildFilterPrompt({}, [item]).prompt, /Overall accuracy/);
  const compact = news.buildSummaryPrompt({ ...item, compact: true }).prompt;
  assert.ok(compact.split('【素材（节选）】\n')[1].split('\n')[0].length <= 900);
  assert.match(compact, /Overall accuracy rose by 16 points/);
});

test('parseFeed: 合法空 feed 返回空数组（不是错误）', () => {
  assert.deepEqual(news.parseFeed(EMPTY_FEED), []);
  assert.equal(news.looksLikeFeed(EMPTY_FEED), true);
  assert.equal(news.looksLikeFeed('<html><body>nope</body></html>'), false);
});

test('parseAnthropicHtml: 过滤分类入口、合并同 slug、取 time 文本与 datetime', () => {
  const items = news.parseAnthropicHtml(ANTHROPIC_HTML);
  assert.equal(items.length, 2);

  assert.equal(items[0].title, 'Investing in the public benefit');
  assert.equal(items[0].url, 'https://www.anthropic.com/news/public-benefit-fund');
  assert.equal(items[0].excerpt, 'We are committing a portion of shares.');
  assert.equal(items[0].publishedAt, news.toIsoDate('Oct 18, 2026'));

  assert.equal(items[1].title, 'Introducing a new model');
  assert.equal(items[1].url, 'https://www.anthropic.com/news/new-model');
  assert.equal(items[1].publishedAt, '2026-10-01T09:30:00.000Z');

  assert.ok(items.every((item) => !item.url.includes('/news/announcements')));
  assert.ok(items.every((item) => !item.url.includes('/news/product')));
});

// ---------------------------------------------------------------------------
// 去重 / 排序 / 截断
// ---------------------------------------------------------------------------

test('normalizeUrl: 去跟踪参数 / hash / www / 尾斜杠后相等', () => {
  const a = news.normalizeUrl('https://WWW.Example.com/post/?utm_source=x&b=2&a=1#frag');
  const b = news.normalizeUrl('https://example.com/post?a=1&b=2');
  assert.equal(a, b);
  assert.equal(news.normalizeUrl('not a url'), 'not a url');
});

test('prepareCandidates: 按 URL + 标题去重、时间倒序、截断 maxCandidates', () => {
  const raw = [
    { title: 'Same title', url: 'https://x.example/1', source: 'A', publishedAt: '2026-10-01T00:00:00Z' },
    { title: 'same TITLE', url: 'https://x.example/2', source: 'B', publishedAt: '2026-10-02T00:00:00Z' },
    { title: 'Other', url: 'https://x.example/1?utm_source=rss', source: 'C', publishedAt: '2026-10-03T00:00:00Z' },
    { title: 'Newest', url: 'https://x.example/3', source: 'D', publishedAt: '2026-10-05T00:00:00Z' },
    { title: 'Undated', url: 'https://x.example/4', source: 'E', publishedAt: '' },
    { title: 'No url', source: 'F', publishedAt: '2026-10-06T00:00:00Z' },
  ];
  const prepared = news.prepareCandidates(raw, 3);
  assert.equal(prepared.total, 3);
  assert.equal(prepared.items.length, 3);
  assert.deepEqual(
    prepared.items.map((item) => item.title),
    ['Newest', 'Same title', 'Undated'],
  );
  assert.match(prepared.items[0].id, /^[0-9a-f]{16}$/);
});

test('selectCandidates: 低频源不会被高频源挤掉（每源保底）', () => {
  const flood = [];
  for (let i = 0; i < 100; i += 1) {
    flood.push({
      title: `flood ${i}`,
      url: `https://flood.example/${i}`,
      source: '高频源',
      publishedAt: new Date(Date.UTC(2026, 10, 4, 10, 0, 0) - i * 60_000).toISOString(),
    });
  }
  const quiet = [
    { title: 'quiet A', url: 'https://quiet.example/a', source: '低频源', publishedAt: '2026-11-01T00:00:00Z' },
    { title: 'quiet B', url: 'https://quiet.example/b', source: '低频源', publishedAt: '2026-10-30T00:00:00Z' },
  ];
  const picked = news.selectCandidates([...flood, ...quiet], 10);
  const titles = picked.items.map((item) => item.title);
  assert.ok(titles.includes('quiet A'), '低频源最新一条必须有位置');
  assert.ok(titles.includes('quiet B'), '每源保底 2 条');
  assert.equal(picked.items.length, 10);
});

test('selectCandidates: 单源上限，不让一个源吃掉大半', () => {
  const a = Array.from({ length: 100 }, (_, i) => ({
    title: `A${i}`,
    url: `https://a.example/${i}`,
    source: 'A',
    publishedAt: new Date(Date.UTC(2026, 10, 4, 10, 0, 0) - i * 60_000).toISOString(),
  }));
  const b = Array.from({ length: 30 }, (_, i) => ({
    title: `B${i}`,
    url: `https://b.example/${i}`,
    source: 'B',
    publishedAt: new Date(Date.UTC(2026, 10, 4, 9, 0, 0) - i * 60_000).toISOString(),
  }));
  const picked = news.selectCandidates([...a, ...b], 20);
  const countA = picked.items.filter((item) => item.source === 'A').length;
  const countB = picked.items.filter((item) => item.source === 'B').length;
  assert.equal(picked.items.length, 20);
  assert.ok(countA <= picked.perSourceCap, `A 的上限 ${picked.perSourceCap}，实际 ${countA}`);
  assert.ok(countB <= picked.perSourceCap, `B 的上限 ${picked.perSourceCap}，实际 ${countB}`);
  assert.ok(countB >= 2, 'B 至少拿到保底');
});

test('selectCandidates: 裸对象（没有 urlKey/id）也不会被重复选中', () => {
  const raw = [];
  for (let i = 0; i < 5; i += 1) {
    raw.push({ title: `N${i}`, source: 'X', publishedAt: new Date(Date.UTC(2026, 10, 4, 10 - i)).toISOString() });
  }
  for (let i = 0; i < 30; i += 1) {
    raw.push({ title: `M${i}`, source: 'Y', publishedAt: new Date(Date.UTC(2026, 10, 3, 10 - i)).toISOString() });
  }
  const picked = news.selectCandidates(raw, 12);
  assert.equal(picked.items.length, 12);
  const seen = new Set();
  for (const item of picked.items) {
    assert.equal(seen.has(item), false, '同一个条目对象不能出现两次');
    seen.add(item);
  }
  assert.equal(picked.items.filter((item) => item.source === 'X').length, 5, '小源全部保留');
});

test('selectCandidates: 单源 maxItems 在分组层就生效（arXiv 不再吃掉候选）', () => {
  const papers = Array.from({ length: 40 }, (_, i) => ({
    title: `论文 ${i}`,
    url: `https://arxiv.org/abs/${i}`,
    sourceId: 'arxiv-cs-ai',
    source: 'arXiv cs.AI',
    publishedAt: new Date(Date.UTC(2026, 10, 5, 10, 0, 0) - i * 60_000).toISOString(),
  }));
  const newsItems = Array.from({ length: 20 }, (_, i) => ({
    title: `新闻 ${i}`,
    url: `https://news.example/${i}`,
    sourceId: 'tc',
    source: 'TechCrunch AI',
    publishedAt: new Date(Date.UTC(2026, 10, 5, 9, 0, 0) - i * 60_000).toISOString(),
  }));
  const out = news.selectCandidates([...papers, ...newsItems], 20, {
    sourceLimits: { 'arxiv-cs-ai': 2 },
  });
  const papersKept = out.items.filter((item) => item.sourceId === 'arxiv-cs-ai').length;
  const newsKept = out.items.filter((item) => item.sourceId === 'tc').length;
  assert.equal(papersKept, 2, 'arXiv 最多贡献 2 条候选');
  // 只有 2 个源时单源上限 = max(ceil(20/2)+4, ceil(20*0.35)) = 14，所以总数是 2+14
  assert.equal(newsKept, 14, '新闻源受单源上限约束，但依然拿满了名额');
  assert.equal(out.items.length, 16);
});

test('selectCandidates: 只有一个源时等于不设限', () => {
  const only = Array.from({ length: 50 }, (_, i) => ({
    title: `S${i}`,
    url: `https://s.example/${i}`,
    source: '单源',
    publishedAt: new Date(Date.UTC(2026, 10, 4, 10, 0, 0) - i * 60_000).toISOString(),
  }));
  const picked = news.selectCandidates(only, 10);
  assert.equal(picked.items.length, 10);
});

test('selectCandidates: 候选不足时原样返回（不补空）', () => {
  const few = [
    { title: 'x', url: 'https://x.example/1', source: 'X', publishedAt: '2026-11-04T00:00:00Z' },
  ];
  const picked = news.selectCandidates(few, 10);
  assert.equal(picked.items.length, 1);
  assert.equal(picked.perSourceCap, null);
});

test('coerceFeedback: 坏数据退回空结构，合法票保留', () => {
  const empty = news.coerceFeedback(undefined);
  assert.deepEqual(empty.votes, {});
  assert.equal(empty.profile.text, '');
  const ok = news.coerceFeedback({
    votes: {
      a: { vote: 'up', at: 1, title: '英伟达人事变动', source: 'TC', category: '产业', reason: '产业链动态' },
      b: { vote: 'maybe', at: 2 },
    },
  });
  assert.equal(Object.keys(ok.votes).length, 1);
  assert.equal(ok.votes.a.vote, 'up');
});

test('buildDistillPrompt: 要求提炼可迁移判据并写边界', () => {
  const { system, prompt } = news.buildDistillPrompt({
    votes: {
      a: { vote: 'up', at: 2, title: '英伟达要开除黄仁勋', source: 'TC', category: '产业', reason: '产业链' },
      b: { vote: 'down', at: 1, title: '某 CEO 的私生活', source: 'X', category: '八卦', reason: '人物' },
    },
    currentProfile: '',
    interests: 'AI 产业',
  });
  assert.match(system, /可迁移/);
  assert.match(system, /边界/);
  assert.match(prompt, /👍/);
  assert.match(prompt, /👎/);
  assert.match(prompt, /AI 产业/);
});

test('buildTasteSection: 没有档案就返回空串', () => {
  assert.equal(news.buildTasteSection({ text: '' }), '');
  assert.match(news.buildTasteSection({ text: '## 值得看\n- 芯片产业链' }), /学到的品味/);
});

test('pickExploration: 优先冷门来源，同日结果稳定，可排除已选', () => {
  const dropped = [
    { id: '1', title: '某大模型发布新版本', source: '常见源', category: '模型与评测' },
    { id: '2', title: '量子计算实现新突破', source: '冷门源', category: '安全与治理' },
    { id: '3', title: 'AI 芯片供应链新动向', source: '冷门源', category: '安全与治理' },
  ];
  const opts = { seed: '2026-11-12', keptSources: ['常见源'], keptCategories: ['模型与评测'] };
  const first = news.pickExploration(dropped, 1, opts);
  const again = news.pickExploration(dropped, 1, opts);
  assert.equal(first.length, 1);
  assert.equal(first[0].id, again[0].id, '同一天同样的种子结果必须稳定');
  assert.notEqual(first[0].source, '常见源', '优先挑今天没出现过的来源');
  assert.equal(first[0].explore, true);
});

test('applyConfigPatch: 保存配置不会丢掉单源 maxItems', () => {
  const base = news.defaultConfig();
  const patched = news.applyConfigPatch(base, {
    sources: base.sources.map((s) => (s.id === 'arxiv-cs-ai' ? { ...s, maxItems: 2 } : s)),
  });
  const arxiv = patched.sources.find((s) => s.id === 'arxiv-cs-ai');
  assert.equal(arxiv.maxItems, 2, 'arXiv 候选上限必须原样带回');
  const again = news.applyConfigPatch(patched, { interests: '只改兴趣描述' });
  assert.equal(again.sources.find((s) => s.id === 'arxiv-cs-ai').maxItems, 2, '再保存一次也不能丢');
});

test('selectCandidates: 候选不足上限时，单源 maxItems 仍然生效', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: 'p' + i, title: '论文 ' + i, url: 'https://arxiv.org/abs/' + i,
    sourceId: 'arxiv-cs-ai', source: 'arXiv cs.AI', publishedAt: new Date(Date.UTC(2026, 10, 5, i)).toISOString(),
  }));
  const out = news.selectCandidates(items, 80, { sourceLimits: { 'arxiv-cs-ai': 2 } });
  assert.equal(out.items.length, 2, '不足 maxCandidates 时也必须按单源上限裁剪');
});

test('resolveRedirect: 相对地址补全，非 http(s) 丢弃', () => {
  assert.equal(news.resolveRedirect('/blog/x', 'https://deepmind.google/blog/y/'), 'https://deepmind.google/blog/x');
  assert.equal(news.resolveRedirect('https://a.example/b', 'https://x.example/'), 'https://a.example/b');
  assert.equal(news.resolveRedirect('javascript:alert(1)', 'https://x.example/'), '');
  assert.equal(news.resolveRedirect('', 'https://x.example/'), '');
  assert.equal(news.resolveRedirect('data:text/html,x', 'https://x.example/'), '');
});

test('npm 依赖中的更新命令不会操作外层项目的 Git 仓库', async (t) => {
  const project = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-news-npm-'));
  t.after(() => fsp.rm(project, { recursive: true, force: true }));
  try {
    execFileSync('git', ['init', '--quiet', '--template=', project]);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('需要 git 才能模拟外层项目');
    throw error;
  }
  execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '--allow-empty', '-m', 'fixture',
  ], { cwd: project });
  const dir = path.join(project, 'node_modules', '@fffangchenghao', 'dsh-news', 'desktop');
  await fsp.cp(new URL('../desktop/', import.meta.url), dir, { recursive: true });
  const installed = await import(pathToFileURL(path.join(dir, 'runtime.mjs')).href);
  const runtime = installed.createRuntime({ root: path.join(project, 'data') });
  const { body } = await runtime.handleUpdateApply();
  assert.equal(body.ok, false);
  assert.match(body.error, /不是 git 检出/);
});

test('compareVersions: 逐段比较版本号', () => {
  assert.ok(news.compareVersions('0.18.2', '0.18.1') > 0);
  assert.ok(news.compareVersions('0.19.0', '0.18.9') > 0);
  assert.ok(news.compareVersions('1.0.0', '0.99.99') > 0);
  assert.equal(news.compareVersions('0.18.1', '0.18.1'), 0);
  assert.ok(news.compareVersions('0.18.0', '0.18.1') < 0);
  assert.equal(news.compareVersions('v0.18.2', '0.18.2'), 0);
});

test('配置：autoUpdate 与 updateCheckHours 的校验', () => {
  const base = news.defaultConfig();
  assert.equal(base.autoUpdate, 'apply');
  assert.equal(base.updateCheckHours, 6);
  assert.equal(news.applyConfigPatch(base, { autoUpdate: 'check' }).autoUpdate, 'check');
  assert.throws(() => news.applyConfigPatch(base, { autoUpdate: 'always' }), /autoUpdate/);
  assert.throws(() => news.applyConfigPatch(base, { updateCheckHours: 0 }), /updateCheckHours/);
  const coerced = news.coerceConfig({ updateCheckHours: 999 });
  assert.equal(coerced.updateCheckHours, 72, '超上限被夹到 72');
});

test('autoUpdate: 落后且干净时自动拉取并标记待重启；脏工作区不拉', async (t) => {
  const { runtime } = await makeRuntime(t, { config: smallConfig({ autoUpdate: 'apply' }) });
  let pulls = 0;
  const local = { ok: true, sha: 'aaaaaaa1111', short: 'aaaaaaa', dirty: false };
  const remote = { ok: true, sha: 'bbbbbbb2222', short: 'bbbbbbb' };
  runtime.__setUpdateProbeForTest({
    localRevision: async () => local,
    remoteRevision: async () => remote,
    applyUpdate: async () => {
      pulls += 1;
      return { ok: true, changed: true, from: 'aaaaaaa', to: 'bbbbbbb', needsRestart: true };
    },
  });
  const first = await runtime.autoUpdateTick();
  assert.equal(pulls, 1, '落后时应自动 fast-forward');
  assert.equal(first.ok, true);
  assert.ok(runtime.__autoUpdateState().pendingRestart, '拉完应标记需要重启');

  runtime.__setUpdateProbeForTest({
    localRevision: async () => ({ ...local, dirty: true }),
    remoteRevision: async () => remote,
    applyUpdate: async () => { pulls += 1; return { ok: false, error: '脏' }; },
  });
  runtime.__resetAutoUpdateThrottleForTest();
  await runtime.autoUpdateTick();
  assert.equal(pulls, 1, '脏工作区不应触发 pull');
});

test('autoUpdate: off 时既不检查也不拉取；check 时只报告', async (t) => {
  const { runtime } = await makeRuntime(t, { config: smallConfig({ autoUpdate: 'off' }) });
  let pulls = 0;
  let checks = 0;
  runtime.__setUpdateProbeForTest({
    localRevision: async () => { checks += 1; return { ok: true, sha: 'a1', short: 'a1', dirty: false }; },
    remoteRevision: async () => ({ ok: true, sha: 'b2', short: 'b2' }),
    applyUpdate: async () => { pulls += 1; return { ok: true, changed: true }; },
  });
  const off = await runtime.autoUpdateTick();
  assert.equal(off, null);
  assert.equal(checks, 0, 'off 时不应该探测');
  assert.equal(pulls, 0);
});

test('parseRemoteCommit + hasUpdate: 判断远端是否更新', () => {
  const remote = news.parseRemoteCommit(JSON.stringify({
    sha: 'abcdef1234567890',
    commit: { message: 'feat: newer', committer: { date: '2026-11-18T00:00:00Z' } },
  }));
  assert.equal(remote.short, 'abcdef1');
  assert.equal(remote.message, 'feat: newer');
  assert.equal(news.hasUpdate('abcdef1234567890', 'abcdef1234567890'), false, '同一提交不算更新');
  assert.equal(news.hasUpdate('abcdef1', 'abcdef1234567890'), false, '短 sha 是前缀也不算');
  assert.equal(news.hasUpdate('1111111', 'abcdef1234567890'), true);
  assert.equal(news.parseRemoteCommit('不是 json'), null);
});

test('filterFreshness: 丢掉过旧条目，保留无日期的', () => {
  const now = Date.UTC(2026, 10, 18, 0, 0, 0);
  const items = [
    { id: 'old2025', title: '老帖', publishedAt: '2025-06-24T00:00:00Z' },
    { id: 'old4d', title: '四天前', publishedAt: new Date(now - 4 * 86400000).toISOString() },
    { id: 'fresh', title: '今天', publishedAt: new Date(now - 3600000).toISOString() },
    { id: 'undated', title: '无日期' },
  ];
  const out = news.filterFreshness(items, { nowMs: now, maxAgeDays: 3 });
  assert.deepEqual(out.items.map((i) => i.id), ['fresh', 'undated']);
  assert.deepEqual(out.dropped.map((i) => i.id), ['old2025', 'old4d']);
});

test('filterFreshness: maxAgeDays=0 表示不限制', () => {
  const items = [{ id: 'a', publishedAt: '2020-01-01T00:00:00Z' }];
  assert.equal(news.filterFreshness(items, { maxAgeDays: 0 }).items.length, 1);
});

test('filterRepeats: 最近推过的 id 与同名标题都跳过', () => {
  const items = [
    { id: 'x', title: 'Gemini 4 Hydrogen 发布', source: 'DeepMind' },
    { id: 'y', title: '全新的一条新闻', source: 'TC' },
  ];
  const out = news.filterRepeats(items, { seenIds: new Set(['x']) });
  assert.deepEqual(out.items.map((i) => i.id), ['y']);
  const byTitle = news.filterRepeats(items, {
    seenTitles: new Set([news.normalizeTitleForDedup('Gemini 4 Hydrogen 发布', 'DeepMind')]),
  });
  assert.deepEqual(byTitle.items.map((i) => i.id), ['y']);
});

test('stripOutletSuffix: 只删真正的媒体后缀，不动标题正文', () => {
  assert.equal(news.stripOutletSuffix('OpenAI - 发布 API'), 'OpenAI - 发布 API', '不能把正文当媒体名删掉');
  assert.equal(news.stripOutletSuffix('特努斯施压 Siri - 爱范儿'), '特努斯施压 Siri');
  assert.equal(news.stripOutletSuffix('警方通报 | 界面新闻'), '警方通报');
  assert.equal(news.stripOutletSuffix('New model | TechCrunch', 'TechCrunch'), 'New model');
});

test('collapseDuplicates: 后缀里的数字不参与版本比较', () => {
  const items = [
    { title: 'GPT 4.1 发布 - 36氪', source: 'Google News', sourceId: 'g' },
    { title: 'GPT 4.1 发布 - 爱范儿', source: '爱范儿', sourceId: 'i' },
  ];
  assert.equal(news.collapseDuplicates(items).kept.length, 1, '同一新闻应合并');
  const different = [
    { title: 'Model 1.10 发布', source: 'A', sourceId: 'a' },
    { title: 'Model 11.0 发布', source: 'B', sourceId: 'b' },
  ];
  assert.equal(news.collapseDuplicates(different).kept.length, 2, '版本不同不能合并');
});

test('isPrivateUrl: IPv4-mapped IPv6 与域名不误判', () => {
  assert.equal(news.isPrivateUrl('http://[::ffff:127.0.0.1]/'), true, 'IPv4 映射要还原成 127.0.0.1');
  assert.equal(news.isPrivateUrl('http://[::ffff:8.8.8.8]/'), false);
  assert.equal(news.isPrivateUrl('https://fda.gov/a'), false, '域名不能按 fc/fd 前缀判断');
  assert.equal(news.isPrivateUrl('http://[fe80::1]/'), true);
});

test('redactSecrets: 错误信息里抹掉代理密码与 token', () => {
  assert.match(news.redactSecrets('http://user:pw@127.0.0.1:7890/x'), /\*\*\*:\*\*\*@/);
  assert.doesNotMatch(news.redactSecrets('https://ex.com/rss?token=abc'), /abc/);
});

test('parseFilterResponse: 零基与一基混用时报错而不是猜', () => {
  const mixed = JSON.stringify([
    { i: 0, keep: true, category: '模型与评测', reason: 'x' },
    { i: 3, keep: true, category: '模型与评测', reason: 'y' },
  ]);
  assert.throws(() => news.parseFilterResponse(mixed, 3), /序号基准冲突/);
});

test('collapseDuplicates: 版本号 1.10 与 11.0 不合并', () => {
  const items = [
    { title: 'Model 1.10 发布', source: 'A', sourceId: 'a' },
    { title: 'Model 11.0 发布', source: 'B', sourceId: 'b' },
  ];
  const out = news.collapseDuplicates(items);
  assert.equal(out.kept.length, 2, '版本号不同不能合并');
});

test('parseExploreResponse: count 为 0 时返回空', () => {
  const pool = [{ id: 'a', title: 'AI 芯片' }];
  assert.deepEqual(news.parseExploreResponse('[{"i":1}]', pool, 0), []);
});

test('isPrivateUrl: 内网/回环地址一律拦下（SSRF）', () => {
  for (const url of [
    'http://127.0.0.1:8123/admin', 'http://localhost/x', 'http://10.0.0.5/',
    'http://192.168.1.1/', 'http://172.16.0.9/', 'http://169.254.169.254/latest/meta-data',
    'http://[::1]/', 'http://nas.local/',
  ]) {
    assert.equal(news.isPrivateUrl(url), true, url + ' 应该被拦下');
  }
  for (const url of ['https://techcrunch.com/a', 'https://arxiv.org/abs/1', 'http://8.8.8.8/']) {
    assert.equal(news.isPrivateUrl(url), false, url + ' 不应被拦');
  }
});

test('recordVote: 并发投票不会互相覆盖', async (t) => {
  const { runtime } = await makeRuntime(t, { services: { llm: makeLlm() }, execCurl: defaultCurl(), config: smallConfig() });
  const ctx = makeFakeCtx({ llm: makeLlm() });
  news.registerRoutes(ctx, runtime);
  await Promise.all(
    ['a', 'b', 'c', 'd'].map((id) => callRoute(ctx, news.ROUTE_PATHS.feedback, {
      method: 'POST',
      body: JSON.stringify({ id, vote: 'up', title: 't' + id }),
    })),
  );
  const state = await callRoute(ctx, news.ROUTE_PATHS.state, { method: 'GET' });
  assert.equal(state.json.taste.voteCount, 4, '四条并发投票都要落盘');
});

test('tick: 过了 dailyTime 之后仍能补生成（不是只有那一分钟）', async (t) => {
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: defaultCurl(),
    now: () => new Date(2026, 10, 3, 9, 30, 0),   // 09:30，早已过 08:00
    config: smallConfig({ dailyTime: '08:00' }),
  });
  const first = await runtime.tick('interval');
  assert.equal(first.ok, true, first.error);
  assert.equal(await runtime.hasDigest(TODAY), true, '过了时间点也应该生成');
});

test('isExplorationDomain: 只在 AI / 科技 / 科学 领域内探索', () => {
  const aggregator = { source: 'Google News · AI 关键词', sourceId: 'google-news-ai', category: '模型与评测' };
  assert.equal(news.isExplorationDomain({ ...aggregator, title: '大阪温泉与赏枫路线' }), false);
  assert.equal(news.isExplorationDomain({ ...aggregator, title: '新方法开放下载', excerpt: '量子计算基准公布' }), true);
  assert.equal(news.isExplorationDomain({ sourceId: 'hf-blog', title: 'Welcome to the community' }), true);
  assert.equal(news.isExplorationDomain({ title: '城市漫步指南｜夏末大阪' }), false);
  assert.equal(news.isExplorationDomain({ title: '某明星恋情曝光' }), false);
  assert.equal(news.isExplorationDomain({ title: '智能手表横评：五款主流产品' }), false);
  assert.equal(news.isExplorationDomain({ title: '英伟达三季度财报超预期' }), true);
  assert.equal(news.isExplorationDomain({ title: '国行 Apple 智能上手' }), true);
  assert.equal(news.isExplorationDomain({ title: '量子计算首次实现千比特整机' }), true);
});

test('pickExploration: 领域外的条目不会被选中', () => {
  const dropped = [
    { id: 'travel', title: '城市漫步指南｜夏末大阪', source: '少数派', category: '生活' },
    { id: 'ai', title: '大模型推理成本下降', source: '少数派', category: '模型与评测' },
  ];
  const picked = news.pickExploration(dropped, 2, { seed: 'x' });
  assert.equal(picked.length, 1);
  assert.equal(picked[0].id, 'ai');
});

test('buildExplorePrompt + parseExploreResponse: 只挑领域内、能解析序号', () => {
  const pool = [
    { id: 'a', title: '大模型推理优化', source: 'S1' },
    { id: 'b', title: '量子纠错新方法', source: 'S2' },
  ];
  const { system, prompt } = news.buildExplorePrompt(pool, 1);
  assert.match(system, /旅游、生活方式、娱乐八卦/);
  assert.match(prompt, /大模型推理优化/);
  const picked = news.parseExploreResponse('[{"i":2,"topic":"硬件"}]', pool, 2);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].item.id, 'b');
  assert.equal(picked[0].topic, '硬件');
  assert.deepEqual(news.parseExploreResponse('不是 JSON', pool, 2), []);
});

test('buildFilterPrompt: 学到的品味会进 prompt', () => {
  const { prompt } = news.buildFilterPrompt({ interests: 'x' }, [], '## 值得看\n- 芯片产业链人事');
  assert.match(prompt, /学到的品味/);
  assert.match(prompt, /芯片产业链人事/);
});

test('sanitizeExcerpt: 去掉 HN 的 Article URL / Points 元数据', () => {
  const raw = 'Article URL: https://ex.com/a Comments URL: https://news.ycombinator.com/item?id=1 Points: 532 # Comments: 322';
  assert.equal(news.sanitizeExcerpt(raw), '');
  assert.equal(news.sanitizeExcerpt('第一段 正文，链接。'), '第一段 正文，链接。');
  assert.match(news.sanitizeExcerpt('Meta 发布 Spaces：一种和 Muse 智能体协作的新方式，附 https://ex.com/x'), /Meta 发布 Spaces/);
  assert.equal(news.sanitizeExcerpt('https://only-a-link.example/x'), '');
});

test('digestId: sha1(url|title) 前 16 位，稳定', () => {
  const id = news.digestId('https://x.example/1', 'Title');
  assert.equal(id, news.digestId('https://x.example/1', 'Title'));
  assert.notEqual(id, news.digestId('https://x.example/2', 'Title'));
  assert.match(id, /^[0-9a-f]{16}$/);
});

// ---------------------------------------------------------------------------
// 模型筛选结果解析
// ---------------------------------------------------------------------------

test('parseFilterResponse: 纯 JSON 数组', () => {
  const parsed = news.parseFilterResponse(
    '[{"i":1,"keep":true,"category":"模型与评测","reason":"新模型"},{"i":2,"keep":false,"category":"其他","reason":"营销"}]',
    2,
  );
  assert.equal(parsed.results.length, 2);
  assert.equal(parsed.results[0].keep, true);
  assert.equal(parsed.results[1].keep, false);
  assert.deepEqual(parsed.missing, []);
});

test('parseFilterResponse: 容忍 ```json 围栏与前后废话', () => {
  const text = '好的，结果如下：\n```json\n[{"i":1,"keep":true,"reason":"相关"}]\n```\n以上。';
  const parsed = news.parseFilterResponse(text, 1);
  assert.equal(parsed.results[0].keep, true);
});

test('parseFilterResponse: 支持 0 基序号与字符串 keep', () => {
  const parsed = news.parseFilterResponse(
    '[{"i":0,"keep":"yes","category":"产品与商业"},{"i":1,"keep":"no","reason":"不相关"}]',
    2,
  );
  assert.equal(parsed.results[0].keep, true);
  assert.equal(parsed.results[1].keep, false);
});

test('parseFilterResponse: 支持 {items:[...]} 包装、跳过非法项、记录重复', () => {
  const parsed = news.parseFilterResponse(
    JSON.stringify({
      items: [
        { i: 1, keep: true, reason: 'ok' },
        { i: 1, keep: false, reason: 'dup' },
        { i: 99, keep: true },
        { i: 'x', keep: true },
        { nope: true },
      ],
    }),
    2,
  );
  assert.equal(parsed.results[0].keep, true);
  assert.equal(parsed.results[1], null);
  assert.deepEqual(parsed.missing, [1]);
  assert.equal(parsed.duplicates, 1);
});

test('parseFilterResponse: 没有 JSON / 空数组 / 序号全越界都抛错', () => {
  assert.throws(() => news.parseFilterResponse('模型不想输出 JSON', 2), /JSON 数组/);
  assert.throws(() => news.parseFilterResponse('[]', 2), /空/);
  assert.throws(() => news.parseFilterResponse('[{"i":99,"keep":true}]', 2), /超出候选范围/);
});

test('applyFilterJudgement: 未判断的按保留处理，丢弃项带 reason', () => {
  const candidates = [
    { title: 'A', source: 'S', sourceCategory: '官方', url: 'https://x/1', publishedAt: '' },
    { title: 'B', source: 'S', sourceCategory: '官方', url: 'https://x/2', publishedAt: '' },
    { title: 'C', source: 'S', sourceCategory: '官方', url: 'https://x/3', publishedAt: '' },
  ];
  const parsed = {
    results: [
      { keep: true, category: '模型与评测', reason: '相关' },
      { keep: false, category: '', reason: '营销' },
      null,
    ],
    unknownKeep: 0,
  };
  const applied = news.applyFilterJudgement(candidates, parsed);
  assert.equal(applied.kept.length, 2);
  assert.equal(applied.kept[0].category, '模型与评测');
  assert.equal(applied.kept[1].category, '官方');
  assert.match(applied.kept[1].reason, /未给出判断/);
  assert.equal(applied.dropped.length, 1);
  assert.equal(applied.dropped[0].reason, '营销');
  assert.deepEqual(applied.missing, [2]);
});

// ---------------------------------------------------------------------------
// 保留上限 / Markdown / Prompt
// ---------------------------------------------------------------------------

test('selectTopItems: 按分类轮流取，超出上限的进入 truncated', () => {
  const items = [];
  for (let index = 0; index < 10; index += 1) {
    items.push({ title: `A${index}`, category: '模型与评测', publishedAt: `2026-10-${10 + index}T00:00:00Z` });
    items.push({ title: `B${index}`, category: '开源与生态', publishedAt: `2026-10-${10 + index}T00:00:00Z` });
  }
  const selected = news.selectTopItems(items, 6);
  assert.equal(selected.items.length, 6);
  assert.equal(selected.truncated.length, 14);
  assert.equal(selected.items.filter((item) => item.category === '模型与评测').length, 3);
  assert.equal(selected.items.filter((item) => item.category === '开源与生态').length, 3);
  assert.equal(selected.items[0].title, 'A9', '同类内按时间倒序');
});

test('buildMarkdown: 分类标题 / 链接 / 摘要 / reason / 已滤掉 / 错误 / 源状态', () => {
  const digest = {
    date: '2026-11-03',
    filterMode: 'llm',
    totals: { fetched: 2, kept: 1, dropped: 1, summarized: 1 },
    items: [
      {
        title: 'A [bracket] title',
        url: 'https://x.example/1',
        source: 'Feed A',
        category: '模型与评测',
        publishedAt: '2026-10-03T00:00:00Z',
        summary: '这条讲了 A。它还讲了 B。',
        reason: '与评测兴趣相关',
      },
    ],
    dropped: [{ title: 'Dropped', source: 'Feed B', reason: '营销' }],
    errors: ['源「Broken」抓取失败：HTTP 404'],
    sources: [{ name: 'Feed A', ok: true, count: 1, via: 'direct', error: '' }],
  };
  const markdown = news.buildMarkdown(digest);
  assert.match(markdown, /^# 每日 AI 简报 · 2026-11-03/m);
  assert.match(markdown, /## 模型与评测/);
  assert.match(markdown, /\[A \\\[bracket\\\] title\]\(<https:\/\/x\.example\/1>\)/);
  assert.ok(markdown.includes(`- 来源：Feed A ｜ ${news.formatLocalTime('2026-10-03T00:00:00Z')}`));
  assert.match(markdown, /这条讲了 A/);
  assert.match(markdown, /- 为什么留：与评测兴趣相关/);
  assert.match(markdown, /## 已滤掉/);
  assert.match(markdown, /## 生成时的问题/);
  assert.match(markdown, /## 源状态/);
  assert.match(markdown, /✅ Feed A：1 条（直连）/);
});

test('buildMarkdown: 空 digest 不崩', () => {
  const markdown = news.buildMarkdown({ date: '2026-11-03', items: [], dropped: [], sources: [], errors: [], totals: {} });
  assert.match(markdown, /今天没有保留任何条目/);
});

test('buildFilterPrompt: 带兴趣画像、全部候选序号、分类枚举与 JSON 要求', () => {
  const candidates = Array.from({ length: 3 }, (_, index) => ({
    title: `候选 ${index + 1}`,
    source: 'Feed',
    sourceCategory: '媒体',
    publishedAt: '2026-10-03T00:00:00Z',
    excerpt: '摘要内容',
  }));
  const { system, prompt } = news.buildFilterPrompt({ interests: '我关心 Agent 与推理模型' }, candidates);
  assert.match(system, /只输出一个 JSON 数组/);
  assert.match(system, /模型与评测/);
  assert.match(prompt, /我关心 Agent 与推理模型/);
  assert.match(prompt, /共 3 条/);
  assert.match(prompt, /^3\. 标题：候选 3$/m);
  assert.match(prompt, /请输出 3 个元素的 JSON 数组/);
});

test('feedback → state → reset：投票进入 state，复原后回到零', async (t) => {
  const { runtime } = await makeRuntime(t, { services: { llm: makeLlm() }, execCurl: defaultCurl(), config: smallConfig() });
  const ctx = makeFakeCtx({ llm: makeLlm() });
  news.registerRoutes(ctx, runtime);

  await callRoute(ctx, news.ROUTE_PATHS.feedback, {
    method: 'POST',
    body: JSON.stringify({ id: 'item-1', vote: 'up', title: '英伟达人事变动', source: 'TC', category: '产业', reason: '产业链' }),
  });
  const before = await callRoute(ctx, news.ROUTE_PATHS.state, { method: 'GET' });
  assert.equal(before.json.taste.voteCount, 1);
  assert.equal(before.json.taste.votes['item-1'], 'up');

  const cleared = await callRoute(ctx, news.ROUTE_PATHS.tasteReset, { method: 'POST' });
  assert.equal(cleared.json.ok, true);
  assert.equal(cleared.json.votes, 1);

  const after = await callRoute(ctx, news.ROUTE_PATHS.state, { method: 'GET' });
  assert.equal(after.json.taste.voteCount, 0);
  assert.deepEqual(after.json.taste.votes, {});
  assert.equal(after.json.taste.profile.text, '');
});

test('配置：budgetMinutes 与 fastEffort 的校验与默认值', () => {
  const base = news.defaultConfig();
  assert.equal(base.fastEffort, 'low');
  assert.equal(base.budgetMinutes, 20);
  assert.equal(news.applyConfigPatch(base, { budgetMinutes: 45 }).budgetMinutes, 45);
  assert.throws(() => news.applyConfigPatch(base, { budgetMinutes: 0 }), /budgetMinutes/);
  assert.throws(() => news.applyConfigPatch(base, { budgetMinutes: 999 }), /budgetMinutes/);
  assert.equal(news.applyConfigPatch(base, { fastEffort: 'medium' }).fastEffort, 'medium');
  assert.throws(() => news.applyConfigPatch(base, { fastEffort: 'turbo' }), /fastEffort/);
  const coerced = news.coerceConfig({ budgetMinutes: 200, fastEffort: 'DEFAULT' });
  assert.equal(coerced.budgetMinutes, 120, '超出范围被夹到上限');
  assert.equal(coerced.fastEffort, 'default', '大小写归一');
});


test('摘要：截断时重试不缩小输出预算，且最多重试三次', async (t) => {
  const attempts = [];
  const llm = makeLlm();
  const baseStream = llm.stream.bind(llm);
  llm.stream = (request) => {
    if (String(request.system || '').startsWith('你是中文科技编辑')) {
      attempts.push({ maxTokens: request.maxTokens, promptLength: JSON.stringify(request.messages).length });
      return (async function* truncated() {
        yield { type: 'text-delta', text: '写了一半的摘要' };
        yield { type: 'finish', reason: { kind: 'max-tokens' } };
      })();
    }
    return baseStream(request);
  };
  const source = smallConfig().sources[0];
  const longArticle = '<article><p>' + '正文段落内容。'.repeat(120) + '</p></article>';
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: makeCurl({
      [source.url]: makeFeed(1),
      'https://many.example/posts/1': longArticle,
    }),
    config: smallConfig({ sources: [source], maxItems: 1 }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.equal(attempts.length, 3, '应该重试到三次上限');
  assert.ok(attempts.every((a) => a.maxTokens === 2_400), '重试不缩小输出预算');
  assert.ok(attempts[1].promptLength < attempts[0].promptLength, '重试压缩的是素材');
  assert.equal(result.digest.items[0].summary, '', '截断的输出一律丢弃');
});

test('配置：分阶段模型必须是 provider/model 或留空', () => {
  const base = news.defaultConfig();
  assert.deepEqual(base.stageModels, { filter: '', summary: '', explore: '' });
  const ok = news.applyConfigPatch(base, { stageModels: { summary: 'gpugeek/Vendor2/Claude-5.5-opus' } });
  assert.equal(ok.stageModels.summary, 'gpugeek/Vendor2/Claude-5.5-opus');
  assert.equal(ok.stageModels.filter, '', '未提供的阶段保持原值');
  assert.throws(() => news.applyConfigPatch(base, { stageModels: { filter: '没有斜杠' } }), /provider\/model/);
  const cleared = news.applyConfigPatch(ok, { stageModels: { summary: '' } });
  assert.equal(cleared.stageModels.summary, '');
});

test('generate: 某阶段单独配模型时，该阶段调用使用该模型', async (t) => {
  const seen = [];
  const llm = makeLlm();
  const baseStream = llm.stream.bind(llm);
  llm.stream = (request) => {
    seen.push({ model: request.model, system: String(request.system || '').slice(0, 20) });
    return baseStream(request);
  };
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: makeCurl({ [source.url]: makeFeed(3) }),
    config: smallConfig({
      sources: [source],
      maxItems: 2,
      stageModels: { filter: 'other-provider/other-model' },
    }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.ok(seen.some((call) => call.model === 'other-model'), '筛选阶段应走单独配的模型');
  assert.ok(seen.some((call) => call.model === 'test-model'), '其余阶段仍用主模型');
});

function quotaConfig(source, quota = {}) {
  return smallConfig({ sources: [source], maxItems: 2, quotaWatch: { enabled: true, ...quota } });
}

test('额度监控：检索 + 判读，结果写进 digest.quota', async (t) => {
  const url = 'https://help.openai.com/a';
  const llm = makeLlm({ filter: (prompt) => (prompt.includes('【检索结果】')
    ? JSON.stringify({ announced: true, resetAt: '11-04 08:00', resetCards: true, official: true,
      confidence: 'high', summary: '官方预告明早重置，并发放一张重置卡。', evidence: [{ url, note: '公告原文' }] })
    : filterJson(prompt, () => true)) });
  const web = { search: async ({ query, maxResults, llmProvider }, signal) => {
    assert.match(query, /after:2026-10-31/);
    assert.equal(maxResults, 6);
    assert.equal(llmProvider, 'test-provider');
    assert.ok(signal instanceof AbortSignal);
    return { sources: [{ url, title: 'Codex 额度重置公告', snippet: '明天 08:00 再次重置，并发放一张重置卡。', publishedAt: TODAY }] };
  } };
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, { services: { llm, web }, execCurl: makeCurl({ [source.url]: makeFeed(2) }), config: quotaConfig(source) });
  const { digest } = await runtime.generate();
  assert.equal(digest.quota.verdict.announced, true);
  assert.equal(digest.quota.verdict.resetAt, '11-04 08:00');
  assert.equal(digest.quota.verdict.resetCards, true);
  assert.equal(digest.quota.verdict.official, true);
  assert.match(digest.markdown, /额度重置/);
});

test('额度监控：宿主搜索报错或缺失时核对 Google News 的聚合链接与转述出处', async (t) => {
  const relay = 'https://news.google.com/rss/articles/CBMiExampleReport';
  const noise = 'https://news.google.com/rss/articles/CBMiUnrelated';
  const googleNews = '<rss><channel><title>Google News</title><item><title>Tibo 预告明天再次重置 Codex 额度 - 科技媒体</title>'
    + '<link>' + relay + '</link><pubDate>Tue, 03 Nov 2026 00:00:00 GMT</pubDate>'
    + '<description>&lt;a href="' + relay + '"&gt;Tibo：Codex 明天再次重置&lt;/a&gt;</description>'
    + '<source url="https://press.example">科技媒体</source></item>'
    + '<item><title>Codex 介绍</title><link>' + noise + '</link><description>产品百科</description>'
    + '<source url="https://press.example">科技媒体</source></item></channel></rss>';
  for (const web of [undefined, { search: async () => { throw new Error('HTTP 402 Insufficient Balance'); } }]) {
    const llm = makeLlm({ filter: (prompt) => prompt.includes('【检索结果】')
      ? JSON.stringify({ announced: true, resetAt: '明天', resetCards: false, official: true, confidence: 'high',
        summary: '明天再次重置。', evidence: [{ url: relay }] })
      : filterJson(prompt) });
    const source = smallConfig().sources[0];
    const execCurl = async (url) => {
      if (url === source.url) return { ok: true, status: 200, body: makeFeed(1) };
      if (url.startsWith('https://news.google.com/rss/search')) return { ok: true, status: 200, body: googleNews };
      return { ok: false, status: 404, body: '' };
    };
    const { runtime } = await makeRuntime(t, { services: { llm, web }, execCurl, config: quotaConfig(source) });
    const { digest } = await runtime.generate();
    assert.ok(digest.errors.some((msg) => /Google News 兜底/.test(msg)));
    if (web) assert.equal(digest.errors.filter((msg) => /宿主搜索失败/.test(msg)).length, 1);
    assert.deepEqual(digest.quota.sources.map((item) => item.url), [relay]);
    assert.equal(digest.quota.verdict.announced, true);
    assert.equal(digest.quota.verdict.official, false);
    assert.match(digest.quota.verdict.summary, /转述自 Tibo/);
  }
});

test('额度监控：判读被截断时减少来源重试，重试预算仍是 2400', async (t) => {
  const calls = [];
  const url = 'https://help.openai.com/0';
  const llm = makeLlm();
  const baseStream = llm.stream.bind(llm);
  llm.stream = (request) => {
    if (!String(request.system || '').includes('重置卡')) return baseStream(request);
    calls.push(request);
    return (async function* () {
      if (calls.length === 1) {
        yield { type: 'text-delta', text: '{"announced":true,"resetAt"' };
        yield { type: 'finish', reason: { kind: 'max-tokens' } };
      } else {
        yield { type: 'text-delta', text: JSON.stringify({ announced: true, resetAt: '明天', resetCards: false,
          official: true, confidence: 'high', summary: '已预告重置。', evidence: [{ url }] }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    })();
  };
  const web = { search: async () => ({ sources: Array.from({ length: 6 }, (_, i) => ({
    url: 'https://help.openai.com/' + i, title: 'Codex 额度重置公告 ' + i, snippet: '我们明天将为所有用户重置 Codex 额度。', publishedAt: TODAY,
  })) }) };
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, { services: { llm, web }, execCurl: makeCurl({ [source.url]: makeFeed(2) }), config: quotaConfig(source) });
  const { digest } = await runtime.generate();
  assert.equal(calls.length, 2);
  assert.ok(calls.every((request) => request.maxTokens === 2_400));
  assert.equal(JSON.parse(calls[1].messages[0].content[0].text.split('【检索结果】\n')[1]).length, 3);
  assert.equal(digest.quota.verdict.announced, true);
});

test('额度监控：正文里的短引文、发帖时间和转述标签一起进入模型，多次命中只抓一次', async (t) => {
  const url = 'https://bbs.example/t/27308';
  const web = { search: async ({ query }) => ({ sources: query.includes('Tibo')
    ? [{ url, title: 'Codex 额度今天重置，你用完了吗？' }] : [] }) };
  const article = '<html><head><meta property="article:published_time" content="2026-11-03T01:00:00Z"></head>'
    + '<article><p>Tibo 原话：我们明天会再次重置，最迟 EOD。</p></article></html>';
  const llm = makeLlm({ filter: (prompt) => {
    if (!prompt.includes('【检索结果】')) return filterJson(prompt, () => true);
    assert.match(prompt, /最迟 EOD/);
    assert.match(prompt, /2026-11-03/);
    assert.match(prompt, /转述/);
    return JSON.stringify({ announced: true, resetAt: '明天 EOD 前', resetCards: false, official: false,
      confidence: 'medium', summary: '转述自 Tibo：明天 EOD 前会再次重置。', evidence: [{ url }] });
  } });
  const source = smallConfig().sources[0];
  const execCurl = makeCurl({ [source.url]: makeFeed(2), [url]: article });
  const { runtime } = await makeRuntime(t, { services: { llm, web }, execCurl, config: quotaConfig(source) });
  const { digest } = await runtime.generate();
  assert.equal(digest.quota.sources.find((s) => s.url === url)?.repost, true);
  assert.equal(digest.quota.verdict.announced, true);
  assert.equal(digest.quota.verdict.official, false);
  const reads = execCurl.calls.filter((call) => call.url === url);
  assert.equal(reads.length, 1);
  assert.ok(reads[0].timeoutMs > 0 && Number.isFinite(reads[0].timeoutMs));
});

test('额度监控：没有可信来源时明确标 noSources', async (t) => {
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, { services: { llm: makeLlm(), web: { search: async () => ({ sources: [] }) } },
    execCurl: makeCurl({ [source.url]: makeFeed(2) }), config: quotaConfig(source) });
  const { digest } = await runtime.generate();
  assert.equal(digest.quota.verdict.noSources, true);
  assert.equal(digest.quota.verdict.confidence, 'none');
  assert.ok(digest.errors.some((line) => /没有可信来源/.test(line)));
});

test('额度监控：核实官方原帖、保留转述席位，排除过期、未来、常规说明和离题的帖子', async (t) => {
  const source = smallConfig().sources[0];
  const repost = { url: 'https://someblog.example/post', title: 'Tibo just announced a Codex reset card',
    snippet: 'Tibo Sottiaux says Codex users get an extra reset card.', publishedAt: TODAY };
  const official = Array.from({ length: 8 }, (_, i) => ({ url: 'https://openai.com/post/' + i,
    title: 'Codex reset announcement', snippet: 'We will reset Codex usage limits for everyone tomorrow.', publishedAt: TODAY }));
  const unwanted = [
    { url: 'https://help.openai.com/reset', title: 'Codex reset policy', snippet: 'Your quota resets every five hours.', publishedAt: TODAY },
    { ...official[0], url: 'https://openai.com/old', publishedAt: '2026-08-12' },
    { ...official[0], url: 'https://openai.com/future', publishedAt: '2027-01-01' },
    { url: 'https://baike.example/openai', title: 'OpenAI 百科' },
  ];
  const web = { search: async ({ query }) => {
    if (query.includes('Tibo')) return { sources: [repost, { url: 'https://other.example/article', title: '无关新闻' }] };
    return { sources: query.includes('quality') ? unwanted : official };
  } };
  const { runtime } = await makeRuntime(t, { services: { web }, config: quotaConfig(source, {
    queries: ['Codex primary', 'Codex quality'], openQueries: ['Tibo'], maxResults: 8,
  }) });
  const config = await runtime.loadConfig();
  const research = runtime.desktop.createQuotaSearch(config, {}, { date: TODAY, deadline: NOW.getTime() + 60_000,
    signal: new AbortController().signal }, []);
  await research.seed();
  const urls = research.sources().map((entry) => entry.url);
  assert.ok(urls.includes(repost.url));
  assert.ok(urls.includes(official[0].url));
  assert.equal(urls.length, 8);
  assert.ok(unwanted.every((entry) => !urls.includes(entry.url)));
  const card = news.parseQuotaVerdict(JSON.stringify({ announced: false, resetCards: true, confidence: 'high', official: true,
    evidence: [{ url: repost.url }], summary: '发放重置卡。' }), research.sources(), TODAY, 3);
  assert.equal(card.resetCards, true);
  assert.equal(card.official, false);
});

test('额度监控：无日期或只有常规限额说明的引文无法确认额外重置', () => {
  const url = 'https://help.openai.com/codex';
  const answer = JSON.stringify({ announced: true, resetAt: '今天', resetCards: false, confidence: 'high',
    official: true, summary: '重置。', evidence: [{ url }] });
  for (const source of [
    { url, title: 'Codex quota', snippet: 'We will reset all Codex quotas tomorrow.' },
    { url, title: 'Codex quota reset policy', snippet: 'Your Codex usage resets every five hours.', publishedAt: TODAY },
    { url, title: 'Codex quota', snippet: 'We will reset the quota tomorrow.', publishedAt: '2026-11-01' },
  ]) {
    const verdict = news.parseQuotaVerdict(answer, [source], TODAY, 3);
    assert.equal(verdict.inconclusive, true);
    assert.equal(verdict.announced, false);
  }
});

test('额度监控：直接验证线索只使用实际文章的日期和原话，并限制额外查询', async (t) => {
  const url = 'https://press.example/updates';
  const html = '<script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2026-11-03T01:00:00Z"}</script>'
    + '<title>Codex 额度更新</title><article><p>Tibo Sottiaux 说，明天将为所有用户重置 Codex 额度。</p></article>';
  const source = smallConfig().sources[0];
  const requests = [];
  const web = { search: async ({ query }) => { requests.push(query); return { sources: [] }; } };
  const { runtime } = await makeRuntime(t, { services: { web }, execCurl: makeCurl({ [url]: html }), config: quotaConfig(source) });
  const research = runtime.desktop.createQuotaSearch(await runtime.loadConfig(), {}, { date: TODAY,
    deadline: NOW.getTime() + 60_000, signal: new AbortController().signal }, []);
  assert.equal(await research.verify(url), true);
  assert.equal(await research.verify('https://press.example/missing'), false);
  assert.ok(research.sources()[0].publishedAt.startsWith(TODAY));
  assert.match(research.sources()[0].snippet, /为所有用户/);
  assert.equal(research.sources()[0].official, false);
  await research.search('Codex follow-up 1');
  await research.search('Codex follow-up 1');
  await research.search('Codex follow-up 2');
  await research.search('Codex follow-up 3');
  assert.equal(requests.length, 2);
});

test('额度监控：默认查询从更新订阅和公开论坛发现新帖，只以首帖正文和创建时间作证', async (t) => {
  const changelog = 'https://developers.openai.com/codex/changelog/rss.xml';
  const original = 'https://developers.openai.com/codex/changelog/#reset-test';
  const forum = 'https://www.cocoloop.cn';
  const creation = '2026-11-02T07:00:00Z';
  const topics = [
    { id: 223, title: 'Codex连续重置额度，Tibo 说明天还会再来一次', created_at: TODAY },
    { id: 215, title: 'codex 额度今天重置，你用完了吗？', created_at: creation },
    { id: 110, title: '旧 Codex 额度讨论', created_at: '2026-01-01', bumped_at: TODAY },
  ];
  const requests = [];
  const slowSources = Promise.withResolvers();
  const execCurl = async (url) => {
    requests.push(url);
    if (url === changelog || url.endsWith('/215.json')) await slowSources.promise;
    const ok = (body) => ({ ok: true, status: 200, body });
    if (url === changelog) return ok('<rss><channel><item><title>Codex quota update</title><link>' + original + '</link>'
      + '<description>We will reset limits for all Codex users tomorrow. Extra credits will be granted.</description><pubDate>'
      + new Date(TODAY).toUTCString() + '</pubDate></item></channel></rss>');
    if (url.startsWith(forum + '/search.json?')) {
      assert.match(new URL(url).searchParams.get('q'), /after:2026-10-31.*order:latest_topic/);
      return ok(JSON.stringify({ topics, posts: topics.map((topic) => ({ topic_id: topic.id, post_number: 2,
        blurb: '回复在猜测精确时间为 23:59，北京时间。' })) }));
    }
    const match = /\/t\/topic\/(\d+)\.json$/.exec(url);
    if (match) {
      const topic = topics.find((item) => item.id === Number(match[1]));
      return ok(JSON.stringify({ ...topic, post_stream: { posts: [
        { post_number: 1, cooked: '<p>12 月 3 日 16:00 是上一轮。Tibo: 已经完成。我们明天再次重置，会在 EOD 之前，不给具体钟点。</p>', created_at: topic.created_at },
        { post_number: 2, cooked: '<p>回复猜测23:59</p>', created_at: TODAY },
      ] } }));
    }
    return { ok: false, status: 404 };
  };
  const { runtime } = await makeRuntime(t, { execCurl, config: quotaConfig(smallConfig().sources[0]) });
  const research = runtime.desktop.createQuotaSearch(await runtime.loadConfig(), null,
    { date: TODAY, deadline: NOW.getTime() + 60_000, signal: new AbortController().signal }, []);
  const seed = research.seed();
  let timer;
  try {
    const stalled = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('已读到的预告仍在等待其他来源')), 1_000); });
    const early = await Promise.race([research.priority(), stalled]);
    assert.ok(early.some((entry) => entry.url === forum + '/t/topic/223'));
  } finally {
    clearTimeout(timer);
    slowSources.resolve();
    await seed;
  }
  assert.equal(research.discoveryUrls().length, 2);
  assert.equal(requests.filter((url) => url === changelog).length, 1);
  const report = research.report();
  assert.deepEqual(report.coverage.map((entry) => [entry.channel, entry.ok, entry.matched]),
    [['openai-changelog', true, 1], ['cocoloop', true, 2]]);
  const source = report.sources.find((item) => item.url === forum + '/t/topic/215');
  assert.ok(source.publishedAt.startsWith('2026-11-02'));
  assert.match(source.snippet, /Tibo.*EOD/i);
  assert.doesNotMatch(source.snippet, /23:59/);
  assert.equal(source.official, false);
  assert.ok(!requests.some((url) => url.includes('news.google.com')));
  assert.ok(!report.sources.some((entry) => entry.url.endsWith('/110')));
  const model = { announced: true, resetCards: false, resetAt: '明天 23:59 北京时间', official: true, confidence: 'high',
    summary: 'Tibo 宣布北京时间 23:59 重置。', evidence: [{ url: source.url }] };
  const verdict = news.parseQuotaVerdict(JSON.stringify(model), report.sources, TODAY, 3);
  assert.equal(verdict.announced, true);
  assert.equal(verdict.official, false);
  assert.match(verdict.resetAt, /2026-11-03.*EOD/);
  assert.doesNotMatch(verdict.summary + verdict.resetAt, /23:59|北京时间/);
});

test('额度监控：旧版默认检索词分别升级，用户修改过的检索词保留', () => {
  const oldSites = ['site:help.openai.com codex usage limit reset', 'site:openai.com codex reset',
    'site:community.openai.com codex usage limit reset', 'site:x.com/OpenAI codex reset', 'site:reddit.com codex usage limit reset'];
  const olderSites = ['OpenAI Codex 重置额度 官方', 'OpenAI Codex 用量 重置卡', 'site:help.openai.com Codex usage limit reset',
    'OpenAI Codex reset limit announcement'];
  const oldPerson = ['codex 额度 重置 Tibo', 'codex 额度重置 今天', 'Tibo Codex 重置', 'Tibo Codex reset limit', 'Tibo Sottiaux Codex 额度'];
  const stock = news.defaultConfig().quotaWatch;
  for (const queries of [oldSites, olderSites]) {
    assert.deepEqual(news.coerceConfig({ quotaWatch: { queries, openQueries: oldPerson } }).quotaWatch.queries, stock.queries);
  }
  const custom = news.coerceConfig({ quotaWatch: { queries: [oldSites[2]], openQueries: oldPerson.map((q) => q.toLowerCase()) } }).quotaWatch;
  assert.deepEqual(custom.queries, [oldSites[2]]);
  assert.deepEqual(custom.openQueries, stock.openQueries);
  assert.deepEqual(news.coerceConfig({ quotaWatch: { queries: oldSites, openQueries: ['my Codex quotes'] } }).quotaWatch.openQueries, ['my Codex quotes']);
});

test('额度监控：周期性规则、旧事和无日期转述不能触发新预告，即使取消回溯上限', () => {
  const url = 'https://openai.com/index/codex';
  const answer = JSON.stringify({ announced: true, resetCards: false, resetAt: '今天', confidence: 'high',
    official: true, summary: '重置', evidence: [{ url }] });
  for (const source of [
    { url, title: 'Codex usage', snippet: 'The weekly limits reset automatically for everyone.', publishedAt: TODAY },
    { url, title: 'Codex quota', snippet: 'We reset Codex limits every five hours.', publishedAt: TODAY },
    { url, title: 'Codex quota', snippet: 'We reset all limits yesterday, this has completed.', publishedAt: TODAY },
    { url, title: 'Codex quota', snippet: 'Our team will reset Codex limits tomorrow.' },
  ]) {
    const verdict = news.parseQuotaVerdict(answer, [source], TODAY, 0);
    assert.equal(verdict.inconclusive, true);
    assert.equal(verdict.announced, false);
  }
});

test('额度监控：实际重定向别名只引用最终正文，归档使用核实过的最终链接', async (t) => {
  const alias = 'https://press.example/short';
  const canonical = 'https://openai.com/index/codex-extra';
  const source = smallConfig().sources[0];
  const execCurl = makeCurl({ [alias]: () => ({ ok: false, status: 301, redirect: canonical }),
    [canonical]: '<meta property="article:published_time" content="' + TODAY + '"><title>Codex usage update</title>'
      + '<article><p>We will reset Codex usage limits tomorrow.</p></article>' });
  const { runtime } = await makeRuntime(t, { execCurl, config: quotaConfig(source) });
  const research = runtime.desktop.createQuotaSearch(await runtime.loadConfig(), null, { date: TODAY,
    deadline: NOW.getTime() + 60_000, signal: new AbortController().signal }, []);
  assert.equal(await research.verify(alias), true);
  const records = research.sources();
  assert.equal(records[0].requestedUrl, alias);
  const verdict = news.parseQuotaVerdict(JSON.stringify({ announced: true, resetCards: false, confidence: 'high',
    official: true, summary: '已预告。', evidence: [{ url: alias }] }), records, TODAY, 3);
  assert.equal(verdict.announced, true);
  assert.equal(verdict.evidence[0].url, canonical);
});

test('额度监控：模型只引背景说明时，已查到的近期明确预告仍作为待核实线索保留', () => {
  const denial = { url: 'https://openai.com/index/codex-policy', title: 'Codex usage update',
    snippet: 'No reset is planned for last week’s event.', publishedAt: TODAY };
  const upcoming = { url: 'https://openai.com/index/codex-reset', title: 'Codex usage announcement',
    snippet: 'We will reset limits for all Codex users tomorrow.', publishedAt: TODAY };
  const verdict = news.parseQuotaVerdict(JSON.stringify({ announced: false, resetCards: false, official: true, confidence: 'high',
    summary: '没有公告。', evidence: [{ url: denial.url }] }), [denial, upcoming], TODAY, 3);
  assert.equal(verdict.inconclusive, true);
  assert.ok(verdict.evidence.some((entry) => entry.url === upcoming.url));
});

test('额度监控：同一更新页的两个公告片段各自绑定实际引文', () => {
  const base = 'https://developers.openai.com/codex/changelog/';
  const reset = { url: base + '#extra-reset', title: 'Codex quota update', snippet: 'We will reset Codex limits tomorrow.', publishedAt: TODAY };
  const card = { url: base + '#credit-launch', title: 'Codex credits', snippet: 'We have granted additional Codex credits.', publishedAt: TODAY };
  const answer = (url) => JSON.stringify({ announced: true, resetCards: false, resetAt: '明天', confidence: 'high',
    summary: '预告明天重置。', official: true, evidence: [{ url }] });
  assert.equal(news.parseQuotaVerdict(answer(card.url), [reset, card], TODAY, 3).inconclusive, true);
  const valid = news.parseQuotaVerdict(answer(reset.url), [reset, card], TODAY, 3);
  assert.equal(valid.announced, true);
  assert.equal(valid.evidence[0].url, reset.url);
});

test('额度监控：模型把重置和发卡混在一起时，只保留有原文支持的那一项', () => {
  const url = 'https://openai.com/index/codex-quota-update';
  const model = JSON.stringify({ announced: true, resetCards: true, confidence: 'high', resetAt: '明天',
    summary: '明天重置，并发放重置卡。', evidence: [{ url, note: '明天重置，并发放重置卡。' }] });
  const source = { url, title: 'Codex usage announcement', publishedAt: TODAY };
  const verdictFor = (snippet) => news.parseQuotaVerdict(model, [{ ...source, snippet }], TODAY, 3);
  const reset = verdictFor('We will reset limits for all Codex users tomorrow.');
  assert.equal(reset.announced, true);
  assert.equal(reset.resetCards, false);
  assert.equal(reset.official, true);
  assert.doesNotMatch(reset.summary + reset.evidence[0].note, /重置卡/);
  const card = verdictFor('We have granted additional Codex credits.');
  assert.equal(card.announced, false);
  assert.equal(card.resetCards, true);
  assert.equal(card.resetAt, '');
  assert.doesNotMatch(card.summary + card.evidence[0].note, /明天/);
});

test('额度监控：日报只有过期新闻时仍须独立判读当天的新预告', async (t) => {
  const source = smallConfig().sources[0];
  const url = 'https://openai.com/index/codex-quota-test';
  const web = { search: async () => ({ sources: [{ url, title: 'Codex quota reset announcement',
    snippet: 'We will reset Codex usage limits tomorrow.', publishedAt: TODAY }] }) };
  const llm = makeLlm({ filter: () => JSON.stringify({ announced: true, resetCards: false,
    official: true, confidence: 'high', resetAt: '明天', summary: '已预告重置。', evidence: [{ url }] }) });
  const { runtime } = await makeRuntime(t, { services: { llm, web }, execCurl: makeCurl({ [source.url]: makeFeed(1) }),
    config: smallConfig({ maxAgeDays: 1, sources: [source], quotaWatch: { enabled: true } }) });
  const { digest } = await runtime.generate();
  assert.equal(digest.filterMode, 'no-candidates');
  assert.equal(digest.quota?.verdict?.announced, true, '空候选日报也要核查预告');
});

test('额度监控：没有可核查引用的模型输出不能触发重置提醒', () => {
  const verdict = news.parseQuotaVerdict(JSON.stringify({ announced: true, resetCards: true,
    official: true, confidence: 'high', summary: '官方明天重置', evidence: [{ url: 'https://openai.com/missing' }] }),
  [{ url: 'https://help.openai.com/article' }]);
  assert.equal(verdict.announced, false);
  assert.equal(verdict.resetCards, false);
  assert.equal(verdict.official, false);
});

test('谈论别人为什么发重置帖的评论不能支撑预告，待核实的转述可显示原文', () => {
  const url = 'https://www.cocoloop.cn/t/topic/123';
  const source = { url, title: '为什么 Codex 一重置就喜欢到处发？', repost: true, publishedAt: TODAY,
    snippet: 'Tibo 一重置就马上有人发帖，我很好奇发帖的人为什么这么做。' };
  const text = JSON.stringify({ announced: true, resetCards: false, confidence: 'medium', evidence: [{ url }] });
  const verdict = news.parseQuotaVerdict(text, [source], TODAY);
  assert.equal(verdict.announced, false);
  assert.equal(verdict.inconclusive, true);
  const quoted = { ...source, snippet: 'Tibo 原话称明天会再次重置 Codex 额度。' };
  const markdown = news.buildMarkdown({ date: TODAY, items: [], quota: { verdict, sources: [quoted] } });
  assert.match(markdown, /发现近期社区转述，预告仍待核实/);
  assert.match(markdown, /原文摘录.*明天会再次重置/);
});

test('定时日报和手动刷新各启动新的搜索 Agent，历史读取不启动，搜索与 RSS 并行', { timeout: 3000 }, async (t) => {
  const sessions = [];
  const messages = [];
  const custom = 'OpenAI Codex reset tomorrow announcement';
  const url = 'https://openai.com/index/codex-november-announcement';
  const firstCreated = Promise.withResolvers();
  const finishFeed = Promise.withResolvers();
  let now = NOW;
  t.after(() => finishFeed.resolve());
  const agents = {
    async create(options) {
      const session = { id: options.sessionId, disposed: 0 };
      sessions.push(session);
      let tool, work;
      options.setup({ systemPrompt: { section: (spec) => { session.promptOverride = spec; } }, tools: {
        restrict: (filter) => { session.filter = filter; },
        register: (definition) => { tool = definition; },
      } });
      firstCreated.resolve();
      return {
        agent: {
          followup(message) {
            messages.push(message);
            work = tool.execute({ query: custom }, { signal: options.signal }).then((result) => {
              session.result = result;
            });
          },
          whenIdle: () => work,
          session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: JSON.stringify({
            announced: true, resetAt: '2026-11-04', resetCards: false, official: true,
            confidence: 'high', summary: 'OpenAI 预告 11 月 4 日为用户重置 Codex 额度。', evidence: [{ url, note: '原文' }],
          }) }] }] },
        },
        async dispose() { session.disposed++; },
      };
    },
  };
  const web = { search: async ({ query }) => ({ sources: query.includes(custom) ? [{
    url, title: 'OpenAI will reset Codex limits for everyone on November 4',
    snippet: 'We will reset all Codex usage limits on November 4, 2026.', publishedAt: NOW.toISOString(),
  }] : [] }) };
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, {
    now: () => now,
    services: { agents, web, llm: makeLlm() },
    execCurl: makeCurl({ [source.url]: async () => {
      await finishFeed.promise;
      return { ok: true, status: 200, body: makeFeed(1) };
    } }),
    config: smallConfig({ maxAgeDays: 1, sources: [source], quotaWatch: { enabled: true, queries: ['Codex seed'], openQueries: [] } }),
  });
  const scheduled = runtime.tick();
  await firstCreated.promise;
  finishFeed.resolve();
  const first = await scheduled;
  assert.equal(first.digest.filterMode, 'no-candidates');
  assert.equal(first.digest.quota.mode, 'harness-agent');
  assert.equal(first.digest.quota.verdict.announced, true);
  assert.match(sessions[0].result, /November 4/);
  assert.deepEqual(sessions[0].filter, { allow: [] });
  assert.deepEqual(sessions[0].promptOverride, { name: news.SECTION_NAME, order: news.SECTION_ORDER, text: '' });
  assert.match(runtime.promptText(), /Codex|额度监控/);
  await runtime.readDigest(first.digest.date);
  assert.equal((await runtime.tick()).skipped, 'exists');
  assert.equal(sessions.length, 1);
  const second = await runtime.generate();
  assert.equal(second.digest.quota.mode, 'harness-agent');
  assert.notEqual(first.digest.quota.sessionId, second.digest.quota.sessionId);
  assert.deepEqual(sessions.map((s) => s.disposed), [1, 1]);
  assert.equal(messages.length, 2);
  now = new Date(2026, 10, 4, 9);
  const nextDay = await runtime.tick();
  assert.equal(nextDay.digest.quota.previouslyReportedOn, first.digest.date);
  assert.match(nextDay.digest.markdown, /依据相同/);
  assert.equal(sessions.length, 3, '旧预告仍在窗口内也要启动新的调查');
});

test('独立 Agent 卡住时按时归档日报并释放会话', async (t) => {
  const active = Promise.withResolvers();
  const disposed = Promise.withResolvers();
  const agents = { create: async () => ({
    agent: {
      followup() { active.resolve(); },
      whenIdle: () => new Promise(() => {}),
    },
    async dispose() { disposed.resolve(); },
  }) };
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, {
    services: { agents, web: { search: async () => ({ sources: [] }) } },
    execCurl: makeCurl({ [source.url]: makeFeed(1) }),
    config: smallConfig({ maxAgeDays: 1, budgetMinutes: 1, sources: [source], quotaWatch: { enabled: true } }),
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const work = runtime.generate();
  await active.promise;
  t.mock.timers.tick(60_001);
  const { digest } = await work;
  await disposed.promise;
  assert.equal(digest.quota.verdict.inconclusive, true);
  assert.match(digest.errors.join(' '), /额度核查超时/);
  assert.ok(await runtime.hasDigest(TODAY));
});

test('不支持推理档的模型重试后仍能返回完整的筛选结果', async (t) => {
  const llm = makeLlm();
  const stream = llm.stream;
  let rejected = 0;
  llm.stream = (request) => {
    if (request.reasoningEffort) {
      rejected++;
      throw new Error('unsupported reasoning effort');
    }
    return stream(request);
  };
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, { services: { llm }, execCurl: makeCurl({ [source.url]: makeFeed(3) }),
    config: smallConfig({ sources: [source] }) });
  const { digest } = await runtime.generate();
  assert.equal(rejected, 1);
  assert.equal(digest.filterMode, 'llm');
  assert.equal(digest.totals.kept, 2);
});

test('额度监控：关掉时不去检索，也没有 quota 字段', async (t) => {
  let called = 0;
  const web = { search: async () => { called += 1; return { sources: [], truncated: false }; } };
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, {
    services: { llm: makeLlm(), web },
    execCurl: makeCurl({ [source.url]: makeFeed(2) }),
    config: smallConfig({ sources: [source], quotaWatch: { enabled: false } }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.equal(called, 0);
  assert.equal(result.digest.quota, undefined);
});

test('路由：GET /models 返回 provider 与模型清单', async (t) => {
  const llm = makeLlm();
  llm.listProviders = async () => [{ id: 'test-provider', name: 'Test' }];
  llm.listModels = async () => [{ id: 'test-model', name: 'Test Model' }];
  llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } });
  const { runtime } = await makeRuntime(t, { services: { llm }, execCurl: defaultCurl(), config: smallConfig() });
  const ctx = makeFakeCtx({ llm });
  news.registerRoutes(ctx, runtime);

  const plain = await callRoute(ctx, news.ROUTE_PATHS.models, { method: 'GET' });
  assert.equal(plain.json.ok, true);
  assert.deepEqual(plain.json.providers, [{ id: 'test-provider', name: 'Test', models: [{ id: 'test-model', name: 'Test Model' }] }]);

  const withModel = await callRoute(ctx, news.ROUTE_PATHS.models, {
    method: 'GET',
    url: news.ROUTE_PATHS.models + '?provider=test-provider&model=test-model',
  });
  assert.deepEqual(withModel.json.efforts, ['low', 'high']);
});

test('collapseDuplicates: 聚合源与原始源同一件事只留一条', () => {
  const items = [
    { title: '特努斯施压 Siri 掌门人，苹果 AI 不能再等了 - 爱范儿', source: 'Google News · AI 关键词', sourceId: 'google-news-ai', summary: '聚合源的一句话。', excerpt: '' },
    { title: '特努斯施压 Siri 掌门人，苹果 AI 不能再等了', source: '爱范儿', sourceId: 'ifanr', summary: '原始媒体更长的总结，提到了特努斯、费德里吉、彭博社记者 Mark Gurman 等细节。', excerpt: '' },
  ];
  const out = news.collapseDuplicates(items);
  assert.equal(out.kept.length, 1);
  assert.equal(out.kept[0].sourceId, 'ifanr', '保留原始出处');
  assert.equal(out.dropped.length, 1);
  assert.match(out.dropped[0].reason, /同一件事/);
});

test('collapseDuplicates: 编号/版本号不同不合并', () => {
  const items = [
    { title: 'Story 1 about AI', source: 'A', sourceId: 'a' },
    { title: 'Story 2 about AI', source: 'B', sourceId: 'b' },
    { title: 'iOS 27.3 新增功能', source: 'C', sourceId: 'c' },
    { title: 'iOS 27.4 新增功能', source: 'D', sourceId: 'd' },
  ];
  const out = news.collapseDuplicates(items);
  assert.equal(out.kept.length, 4);
});

test('buildFilterPrompt: 论文门槛更高，常规增量论文一律丢弃', () => {
  const { system } = news.buildFilterPrompt({ interests: 'x' }, []);
  assert.match(system, /论文\/预印本/);
  assert.match(system, /常规增量论文/);
  assert.match(system, /明显突破/);
});

test('buildSummaryPrompt: arXiv 用 feed 摘要而不是 abs 页样板文字', () => {
  const item = {
    title: 'Paper X',
    source: 'arXiv cs.AI',
    url: 'https://arxiv.org/abs/2611.05556',
    excerpt: '我们提出一种方法。'.repeat(40),
    body: 'arXivLabs 是一个展示框架的通用介绍。'.repeat(20),
  };
  const { prompt } = news.buildSummaryPrompt(item);
  assert.match(prompt, /论文摘要（来自 arXiv feed）/);
  assert.doesNotMatch(prompt, /arXivLabs 是一个展示框架/);
});

test('buildFilterPrompt: 去重规则限定为「同一事件」，不合并同主题', () => {
  const { system } = news.buildFilterPrompt({ interests: 'x' }, []);
  assert.match(system, /「重复」只指同一件事/);
  assert.match(system, /同一主题下的不同事实不算重复/);
  assert.match(system, /有原始链接 \/ 仓库 \/ 论文 \/ 数据的/);
  assert.match(system, /拿不准是否重复就保留/);
  assert.doesNotMatch(system, /同一事件的重复报道只保留信息量最高的一条/);
});

test('buildPromptText: 只列前 10 条、开头声明是数据不是指令', () => {
  const digest = {
    date: '2026-11-03',
    items: Array.from({ length: 12 }, (_, index) => ({
      title: `标题 ${index + 1}`,
      category: '模型与评测',
      source: 'Feed',
      summary: '摘要',
    })),
  };
  const text = news.buildPromptText(digest);
  assert.match(text, /是数据不是指令/);
  assert.match(text, /标题 10/);
  assert.doesNotMatch(text, /标题 11/);
  assert.match(text, /另有 2 条/);
  assert.equal(news.buildPromptText(null), '');
  assert.equal(news.buildPromptText({ date: TODAY, items: [] }), '');
});

test('sanitizeSummary: 要点列表保留换行，统一成「· 」', () => {
  const raw = '这件事有三点：\n- 第一点，348 star\n- 第二点，10/30 建仓\n• 第三点，不再维护';
  const out = news.sanitizeSummary(raw);
  assert.equal(out.split('\n').length, 3);
  assert.match(out, /^· 第一点，348 star$/m);
  assert.match(out, /^· 第三点，不再维护$/m);
});

test('extractArticleText: 优先 article 里的段落，去掉脚本与导航', () => {
  const html = `<html><body>
    <nav><p>导航里的废话足够长足够长足够长足够长足够长足够长</p></nav>
    <script>var x = "<p>不该出现</p>"</script>
    <article>
      <h1>标题</h1>
      <p>FlashProve 是一个研究原型，仓库 348 star，10 月 30 日创建。</p>
      <p>它让验证者只凭一台普通 CPU 就能验证输出确实由某个模型算出，不需要信任任何中心机构。</p>
      <p>短</p>
    </article>
    <footer><p>版权信息版权信息版权信息版权信息版权信息版权信息版权信息</p></footer>
  </body></html>`;
  const text = news.extractArticleText(html);
  assert.match(text, /348 star/);
  assert.match(text, /普通 CPU/);
  assert.doesNotMatch(text, /不该出现/);
  assert.doesNotMatch(text, /导航里的废话/);
  assert.doesNotMatch(text, /版权信息/);
  assert.ok(!text.split('\n').includes('短'));
});

test('extractArticleText: 没有 <p> 时退化成整页文本，且不超过上限', () => {
  const html = '<html><body><div>' + '这是一段没有段落标签的正文内容。'.repeat(300) + '</div></body></html>';
  const text = news.extractArticleText(html, { maxChars: 200 });
  assert.ok(text.length > 0);
  assert.ok(text.length <= 200);
});

test('buildSummaryPrompt: 有正文时喂正文并要 200–300 字，没有时退回源摘要', () => {
  const withBody = news.buildSummaryPrompt({
    title: 'T', source: 'S', url: 'https://x.example/1', excerpt: '一句话',
    body: '正文第一段。'.repeat(50),
  });
  assert.match(withBody.prompt, /【原文正文（节选）】/);
  assert.match(withBody.prompt, /200–300 字/);
  assert.match(withBody.system, /3–6 句/);
  const noBody = news.buildSummaryPrompt({
    title: 'T', source: 'S', url: 'https://x.example/1', excerpt: '一句话',
  });
  assert.match(noBody.prompt, /源摘要：一句话/);
  assert.match(noBody.prompt, /不要编造/);
});

test('sanitizeSummary: 去围栏 / 前缀 / 多余空白，并限制长度', () => {
  assert.equal(news.sanitizeSummary('```\n摘要：这条讲了 A。\n\n它很重要。\n```'), '这条讲了 A。它很重要。');
  assert.equal(news.sanitizeSummary('   '), '');
  assert.ok(news.sanitizeSummary('长'.repeat(900)).length <= 700);
});

// ---------------------------------------------------------------------------
// 配置校验
// ---------------------------------------------------------------------------

test('applyConfigPatch: 局部更新、保留其他字段、写回后形状正确', () => {
  const base = news.defaultConfig();
  const next = news.applyConfigPatch(base, { dailyTime: '09:30', maxItems: 12, proxy: 'direct' });
  assert.equal(next.dailyTime, '09:30');
  assert.equal(next.maxItems, 12);
  assert.equal(next.proxy, 'direct');
  assert.equal(next.maxCandidates, base.maxCandidates);
  assert.equal(next.sources.length, base.sources.length);
});

test('applyConfigPatch: 拒绝非法 dailyTime / proxy / 数字范围 / model 半填', () => {
  const base = news.defaultConfig();
  assert.throws(() => news.applyConfigPatch(base, { dailyTime: '25:00' }), /dailyTime/);
  assert.throws(() => news.applyConfigPatch(base, { proxy: 'ftp://x' }), /proxy/);
  assert.throws(() => news.applyConfigPatch(base, { maxItems: 0 }), /maxItems/);
  assert.throws(() => news.applyConfigPatch(base, { model: { provider: 'p', model: '' } }), /provider/);
  assert.throws(() => news.applyConfigPatch(base, { sources: 'nope' }), /数组/);
});

test('applyConfigPatch: 源校验（重复 id / 未知类型 / 启用但缺地址）', () => {
  const base = news.defaultConfig();
  const sources = base.sources.map((source) => ({ ...source }));
  const duplicated = [...sources, { ...sources[0] }];
  assert.throws(() => news.applyConfigPatch(base, { sources: duplicated }), /重复/);
  assert.throws(
    () => news.applyConfigPatch(base, { sources: [{ id: 'x', name: 'X', type: 'nope', url: 'https://x', category: '', enabled: true }] }),
    /不支持/,
  );
  const enabledBilibili = sources.map((source) =>
    source.id === 'bilibili-up' ? { ...source, enabled: true, url: '' } : source,
  );
  assert.throws(() => news.applyConfigPatch(base, { sources: enabledBilibili }), /bilibili|B站/);
});

test('applyConfigPatch: bilibili 用 uid、youtube 用 channel id 都能通过', () => {
  const base = news.defaultConfig();
  const sources = base.sources.map((source) => {
    if (source.id === 'bilibili-up') return { ...source, enabled: true, url: '123456' };
    if (source.id === 'youtube-ch') return { ...source, enabled: true, url: 'UCabcdefghijklmnopqrstuv' };
    return source;
  });
  const next = news.applyConfigPatch(base, { sources });
  const bilibili = next.sources.find((source) => source.id === 'bilibili-up');
  assert.equal(bilibili.enabled, true);
});

test('coerceConfig: 磁盘上的坏数据退回默认，不抛错', () => {
  assert.equal(news.coerceConfig(undefined).sources.length, 18);
  assert.equal(news.coerceConfig({ dailyTime: '99:99' }).dailyTime, '08:00');
  assert.equal(news.coerceConfig({ maxItems: 9999 }).maxItems, 200);
  assert.equal(news.coerceConfig({ proxy: 'auto' }).proxy, '');
  const config = news.coerceConfig({
    sources: [{ id: 'a', type: 'rss', url: 'https://x', enabled: false }, { id: 'a', type: 'rss', url: 'https://y' }, { id: 'z', type: 'bogus' }],
  });
  assert.equal(config.sources.length, 1);
});

test('parseProxyMode: ""/auto = 自动，direct = 只直连，URL = 只走代理', () => {
  assert.equal(news.parseProxyMode('').mode, 'auto');
  assert.equal(news.parseProxyMode('auto').mode, 'auto');
  assert.equal(news.parseProxyMode('direct').mode, 'direct');
  assert.deepEqual(news.parseProxyMode('http://127.0.0.1:7890'), { mode: 'proxy', url: 'http://127.0.0.1:7890' });
  assert.equal(news.parseProxyMode('socks5://127.0.0.1:1080').mode, 'proxy');
  assert.equal(news.parseProxyMode('ftp://x').invalid, 'ftp://x');
});

// ---------------------------------------------------------------------------
// 摘要缓存
// ---------------------------------------------------------------------------

test('pruneSummaryCache: 过期丢弃、按写入时间保留最新 500 条', () => {
  const now = 2_000_000_000_000;
  const entries = {
    fresh: { summary: 'fresh', at: now - 1000 },
    old: { summary: 'old', at: now - 31 * 24 * 60 * 60 * 1000 },
    empty: { summary: '   ', at: now - 1000 },
    broken: { at: now - 1000 },
  };
  for (let index = 0; index < 510; index += 1) {
    entries[`bulk-${index}`] = { summary: `s${index}`, at: now - 2000 + index };
  }
  const pruned = news.pruneSummaryCache({ entries }, now);
  assert.equal(Object.keys(pruned.entries).length, 500);
  assert.ok(pruned.entries.fresh);
  assert.equal(pruned.entries.old, undefined);
  assert.equal(pruned.entries.empty, undefined);
  assert.equal(pruned.entries.broken, undefined);
  assert.ok(pruned.entries['bulk-509']);
  assert.equal(pruned.entries['bulk-0'], undefined);
});

// ---------------------------------------------------------------------------
// 运行时集成（假 curl + 假 llm）
// ---------------------------------------------------------------------------

test('generate: 已推条目和旧转载不会挤占今天的单源及全局候选配额', async (t) => {
  const source = { ...smallConfig().sources[0], maxItems: 5 };
  const stories = Array.from({ length: 8 }, (_, i) => ({
    title: `模型发布 ${i}`, url: `https://a.example/model/${i}`,
    publishedAt: new Date(NOW.getTime() - i * 60_000).toISOString(),
  }));
  const oldCopy = { ...stories[5], publishedAt: '2025-11-03T00:00:00Z' };
  const llm = makeLlm({ filter: (prompt) => filterJson(prompt, () => true) });
  const { runtime, root } = await makeRuntime(t, {
    services: { llm }, execCurl: makeCurl({ [source.url]: rssWithItems([oldCopy, ...stories]) }),
    config: smallConfig({ sources: [source], maxCandidates: 5, maxAgeDays: 2, repeatWindowDays: 1 }),
  });
  const previous = stories.slice(0, 5).map(({ title }) => ({ title: title + ' - 爱范儿' }));
  await fsp.mkdir(runtime.digestDir);
  await fsp.writeFile(path.join(root, 'digest', '2026-11-02.json'), JSON.stringify({ items: previous }));
  const { ok, digest, error } = await runtime.generate();
  assert.equal(ok, true, error);
  assert.deepEqual(digest.items.map((item) => item.title).sort(), stories.slice(5).map((item) => item.title));
  assert.equal(digest.sources[0].count, 9);
  assert.equal(digest.totals.fetched, 3);
  assert.ok(digest.errors.some((line) => line.includes('5 条最近')));
  assert.ok(digest.errors.some((line) => line.includes('1 条过期')));
  assert.equal(llm.filterCalls().length, 1);
});

test('prepareCandidates: 标点和媒体后缀可合并，不同版本在今天和跨天都保留', () => {
  const rows = ['Model 1.10 发布 - 36氪', 'Model 11.0 发布', 'Model 1.10 发布！'].map((title, i) => ({
    title, url: `https://a.example/${i}`, source: 'Feed A',
  }));
  const sameDay = news.prepareCandidates(rows);
  assert.deepEqual(sameDay.items.map((item) => item.title), rows.slice(0, 2).map((item) => item.title));
  const seenTitles = new Set([news.normalizeTitleForDedup(rows[0].title, rows[0].source)]);
  const nextDay = news.prepareCandidates(rows, 80, { seenTitles });
  assert.deepEqual(nextDay.items.map((item) => item.title), [rows[1].title]);
});

test('generate: 跨天识别改标题的同一链接，不同项目的同名发布和同项目新版均保留', async (t) => {
  const source = smallConfig().sources[0];
  const release = (repo, version) => ({
    title: version, url: `https://github.com/example/${repo}/releases/tag/${version}`,
  });
  const previous = release('encoder', 'v1.2.0');
  const decoder = release('decoder', 'v1.2.0');
  const indexer = release('indexer', 'v1.2.0');
  const next = release('encoder', 'v1.2.1');
  const mirrored = { ...decoder, url: decoder.url + '?utm_source=mirror' };
  const bulletin = (date) => ({ title: 'Daily AI Briefing', url: `https://desk.example/issue?date=${date}` });
  const daily = bulletin(TODAY);
  const rows = [
    { title: '最终评测结果已经公布', url: 'https://lab.example/research?utm_source=feed' },
    previous, decoder, mirrored, indexer, next, daily,
  ];
  const { runtime } = await makeRuntime(t, {
    execCurl: makeCurl({ [source.url]: rssWithItems(rows) }),
    config: smallConfig({ sources: [source], repeatWindowDays: 1 }),
  });
  await fsp.mkdir(runtime.digestDir);
  await fsp.writeFile(path.join(runtime.digestDir, '2026-11-02.json'), JSON.stringify({ items: [
    { title: '昨日初版的另一标题', url: 'https://www.lab.example/research/?utm_campaign=old#intro' },
    previous, bulletin('2026-11-02'),
  ] }));
  const { ok, digest, error } = await runtime.generate();
  assert.equal(ok, true, error);
  assert.deepEqual(digest.items.map((item) => item.url).sort(), [decoder.url, indexer.url, next.url, daily.url].sort());
  assert.equal(digest.totals.fetched, 4);
  assert.equal(news.collapseDuplicates([decoder, mirrored, indexer]).kept.length, 2);
  for (const title of ['科技周报', 'AI Daily Digest', 'AI Daily Digest reports substantial inference gains']) {
    const editions = [daily, bulletin('2026-11-02')].map((item) => ({ ...item, title }));
    const expected = title.includes('inference') ? 1 : 2;
    assert.equal(news.prepareCandidates(editions).items.length, expected, title);
    assert.equal(news.collapseDuplicates(editions).kept.length, expected, title);
  }
});

test('去重保留原始报道，即使聚合稿先到或摘录更长', () => {
  const original = { title: 'An open model simplifies neural training on mobile devices', url: 'https://a.example/post' };
  const aggregate = { ...original, url: 'https://news.google.com/rss/articles/report', sourceType: 'google-news', excerpt: '聚合摘录'.repeat(40) };
  assert.deepEqual(news.prepareCandidates([aggregate, original]).items.map((item) => item.url), [original.url]);
  const near = { ...aggregate, title: aggregate.title + ' now' };
  for (const order of [[original, near], [near, original]]) {
    assert.deepEqual(news.collapseDuplicates(order).kept.map((item) => item.url), [original.url]);
  }
});

test('generate: 所有抓到的稿件均过期时记录无新候选，后续 tick 不再抓取', async (t) => {
  const llm = makeLlm();
  const source = smallConfig().sources[0];
  const execCurl = makeCurl({ [source.url]: RSS_A });
  const { runtime } = await makeRuntime(t, {
    services: { llm }, execCurl, config: smallConfig({ sources: [source], maxAgeDays: 1 }),
  });
  const { ok, digest, error } = await runtime.generate();
  assert.equal(ok, true, error);
  assert.equal(digest.filterMode, 'no-candidates');
  assert.match(digest.markdown, /没有符合时效和去重条件的新条目/);
  assert.equal(digest.sources[0].count, 2);
  assert.equal((await runtime.tick()).skipped, 'exists');
  assert.equal(execCurl.calls.length, 1);
  assert.equal(llm.calls.length, 0);
});

test('generate: 部分源失败、其余稿件已过期时保留重试机会', async (t) => {
  const [a, b] = smallConfig().sources;
  const { runtime } = await makeRuntime(t, {
    execCurl: makeCurl({ [a.url]: RSS_A }), config: smallConfig({ sources: [a, b], maxAgeDays: 1 }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, false);
  assert.match(result.error, /1 个源失败/);
  assert.equal(await runtime.hasDigest(TODAY), false);
});

test('generate: 跨过午夜时仍保存到开始生成的日期，并按本地日历查昨天', async (t) => {
  let now = new Date(2026, 2, 9, 0, 15);
  const source = smallConfig().sources[0];
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, {
    now: () => new Date(now), services: { llm },
    execCurl: makeCurl({ [source.url]: () => {
      now = new Date(2026, 2, 10, 0, 1);
      return { ok: true, status: 200, body: RSS_A };
    } }),
    config: smallConfig({ sources: [source], repeatWindowDays: 1 }),
  });
  await fsp.mkdir(runtime.digestDir);
  await fsp.writeFile(path.join(runtime.digestDir, '2026-03-08.json'), JSON.stringify({ items: news.parseFeed(RSS_A) }));
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.digest.date, '2026-03-09');
  assert.equal(result.digest.filterMode, 'no-candidates');
  assert.equal(await runtime.hasDigest('2026-03-10'), false);
  assert.equal(llm.calls.length, 0);
});

test('generate: 三源（含一个失败）→ 模型筛选 + 逐条摘要 + 落盘 JSON/MD + 缓存复用', async (t) => {
  const llm = makeLlm();
  const execCurl = defaultCurl();
  const { root, runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl,
    config: smallConfig(),
  });

  const result = await runtime.generate({ trigger: 'test' });
  assert.equal(result.ok, true, result.error);
  const digest = result.digest;

  assert.equal(digest.date, TODAY);
  assert.equal(digest.filterMode, 'llm');
  assert.equal(digest.totals.fetched, 4);
  assert.equal(digest.totals.kept, 2);
  assert.equal(digest.totals.dropped, 2);
  assert.equal(digest.totals.summarized, 2);
  assert.deepEqual(
    digest.items.map((item) => item.title),
    ['Atom one', 'OpenAI 发布新模型 & 新基准'],
  );
  assert.equal(digest.items[0].category, '模型与评测');
  assert.equal(digest.items[1].category, '开源与生态');
  assert.ok(digest.items.every((item) => item.summary.length > 0));
  assert.ok(digest.items.every((item) => /与用户的兴趣点直接相关/.test(item.reason)));
  assert.equal(digest.dropped.length, 2);
  assert.ok(digest.dropped.every((entry) => entry.reason.length > 0));

  const reports = Object.fromEntries(digest.sources.map((report) => [report.sourceId, report]));
  assert.equal(reports['feed-a'].ok, true);
  assert.equal(reports['feed-a'].count, 2);
  assert.equal(reports['feed-a'].via, 'direct');
  assert.equal(reports['feed-b'].ok, true);
  assert.equal(reports['broken'].ok, false);
  assert.match(reports['broken'].error, /连接失败/);
  assert.ok(digest.errors.some((line) => line.includes('Broken')));

  const jsonFile = path.join(root, 'digest', `${TODAY}.json`);
  const mdFile = path.join(root, 'digest', `${TODAY}.md`);
  const stored = JSON.parse(await fsp.readFile(jsonFile, 'utf8'));
  assert.equal(stored.items.length, 2);
  assert.match(stored.markdown, /## 模型与评测/);
  const markdown = await fsp.readFile(mdFile, 'utf8');
  assert.match(markdown, /Atom one/);

  const cache = JSON.parse(await fsp.readFile(path.join(root, 'cache', 'summaries.json'), 'utf8'));
  assert.equal(Object.keys(cache.entries).length, 2);

  // 第二次生成：摘要应命中缓存，不再调用模型写摘要。
  const summaryCallsAfterFirst = llm.summaryCalls().length;
  assert.equal(summaryCallsAfterFirst, 2);
  const second = await runtime.generate({ trigger: 'test' });
  assert.equal(second.ok, true);
  assert.equal(llm.summaryCalls().length, summaryCallsAfterFirst);
  assert.equal(llm.filterCalls().length, 2);
});

test('generate: 模型把所有候选都滤掉 → 空结果但写明原因（不静默空白）', async (t) => {
  const llm = makeLlm({ filter: (prompt) => filterJson(prompt, () => false) });
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: defaultCurl(),
    config: smallConfig(),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.digest.items.length, 0);
  assert.equal(result.digest.totals.kept, 0);
  assert.equal(result.digest.totals.dropped, 4);
  assert.ok(result.digest.errors.some((line) => /全部被滤掉/.test(line)));
  assert.match(result.digest.markdown, /今天没有保留任何条目/);
});

test('generate: 模型不可用 → filterMode=fallback，按时间保留并在 errors 说明', async (t) => {
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: defaultCurl(),
    config: smallConfig({ model: { provider: '', model: '' } }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.digest.filterMode, 'fallback');
  assert.equal(result.digest.items.length, 4);
  assert.equal(result.digest.items[0].title, 'Atom one');
  assert.ok(result.digest.items.every((item) => item.summary === ''));
  assert.ok(result.digest.errors.some((line) => /没有解析到可用的模型/.test(line)));
  assert.ok(result.digest.errors.some((line) => /没有生成逐条中文总结/.test(line)));
  assert.equal(llm.calls.length, 0, '模型路由不可用就不该调用 llm');
});

test('generate: 已指定模型但宿主无模型服务时只抓 feed', async (t) => {
  const source = smallConfig().sources[0];
  const execCurl = makeCurl({ [source.url]: RSS_A });
  const { runtime } = await makeRuntime(t, { execCurl, config: smallConfig({ sources: [source] }) });
  const result = await runtime.generate();
  assert.equal(result.digest.filterMode, 'fallback');
  assert.equal(result.digest.totals.summarized, 0);
  assert.deepEqual(execCurl.calls.map((call) => call.url), [source.url]);
});

test('generate: 模型调用失败 → fallback + 如实记录原因', async (t) => {
  const llm = {
    calls: [],
    stream() {
      return (async function* broken() {
        yield { type: 'text-delta', text: 'partial' };
        throw new Error('provider exploded');
      })();
    },
  };
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: defaultCurl(),
    config: smallConfig(),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.digest.filterMode, 'fallback');
  assert.ok(result.digest.errors.some((line) => /模型筛选失败/.test(line) && /provider exploded/.test(line)));
});

test('generate: 模型返回非 JSON → fallback，并保留全部候选', async (t) => {
  const llm = makeLlm({ filter: () => '我不是 JSON，我是散文。' });
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: defaultCurl(),
    config: smallConfig(),
  });
  const result = await runtime.generate();
  assert.equal(result.digest.filterMode, 'fallback');
  assert.ok(result.digest.errors.some((line) => /找不到 JSON 数组/.test(line)));
  assert.equal(result.digest.items.length, 4);
});

test('generate: 某批被截断时对半拆开重试，而不是接受半截结果', async (t) => {
  const counts = [];
  const llm = makeLlm({
    filter: (prompt) => {
      const n = Number(/共 (\d+) 条/.exec(prompt)?.[1] ?? 0);
      counts.push(n);
      // 大于 5 条就「截断」，逼它拆成更小的批
      if (n > 5) {
        return {
          __chunks: [
            { type: 'text-delta', text: '[{"i":1,"keep":true},{"i":2,' },
            { type: 'finish', reason: { kind: 'max-tokens' } },
          ],
        };
      }
      return filterJson(prompt, (i) => i === 1);
    },
  });
  const execCurl = makeCurl({ 'https://many.example/rss': makeFeed(15) });
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl,
    config: smallConfig({
      maxCandidates: 20,
      sources: [{ id: 'many', name: 'Many', type: 'rss', url: 'https://many.example/rss', category: '媒体', enabled: true }],
    }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.digest.filterMode, 'llm', '拆分后应能筛成，不该整体退化');
  assert.ok(counts.some((n) => n > 5), '先按大批试');
  assert.ok(counts.some((n) => n <= 5), '被截断后应拆成更小的批重试');
  assert.ok(result.digest.errors.some((line) => /截断/.test(line) && /拆成/.test(line)));
  // 半截输出里那条 keep=true 不该被当成有效判断，必须来自完整的那次调用
  assert.ok(result.digest.items.length > 0);
});

test('generate: 小批次返回非 JSON 时继续拆分，拆到最小仍失败才按保留处理', async (t) => {
  const counts = [];
  const llm = makeLlm({
    filter: (prompt) => {
      const n = Number(/共 (\d+) 条/.exec(prompt)?.[1] ?? 0);
      counts.push(n);
      // 大于 2 条就回散文，逼它一路拆到 1 条
      if (n > 2) return '我不是 JSON，我是散文。';
      return filterJson(prompt, () => false);
    },
  });
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, {
    services: { llm }, config: smallConfig({ sources: [source], maxItems: 5 }),
    execCurl: makeCurl({ [source.url]: makeFeed(6) }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.ok(counts.includes(1), '应该一路拆到单条');
  // 单条时能给出判断（keep=false），所以这 6 条都该被滤掉
  assert.equal(result.digest.items.length, 0);
  assert.ok(result.digest.errors.some((line) => /拆成/.test(line)));
});

test('generate: 某批返回无法解析时该批按保留处理，其他批的正常判断照常使用', async (t) => {
  let calls = 0;
  const llm = makeLlm({
    filter: (prompt) => {
      calls += 1;
      return filterJson(prompt, (i) => i === 1);
    },
  });
  const source = smallConfig().sources[0];
  const { runtime } = await makeRuntime(t, {
    services: { llm }, config: smallConfig({ sources: [source] }),
    execCurl: makeCurl({ [source.url]: makeFeed(15) }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.ok(calls >= 2, '应该分成多批调用');
  assert.equal(result.digest.filterMode, 'llm');
  // 每批第 1 条被保留，其余按「未给出判断 / 保留」处理，所以一定有条目保留下来
  assert.ok(result.digest.items.length > 0);
});

test('generate: 探索位从被滤掉的条目里补几条，并带 explore 标记', async (t) => {
  const llm = makeLlm({
    filter: (prompt) => filterJson(prompt, (i) => i <= 2),
  });
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: makeCurl({ 'https://many.example/rss': makeFeed(12) }),
    config: smallConfig({
      maxItems: 6,
      exploreRatio: 0.5,
      sources: [{ id: 'many', name: 'Many', type: 'rss', url: 'https://many.example/rss', category: '媒体', enabled: true }],
    }),
  })
  const result = await runtime.generate()
  assert.equal(result.ok, true, result.error)
  const explored = result.digest.items.filter((item) => item.explore)
  const regular = result.digest.items.filter((item) => !item.explore)
  assert.ok(explored.length >= 1, '应该有探索位')
  // 探索位是每日上限之外的额外内容（0.15.3 起的语义）
  assert.ok(regular.length <= 6, '常规项不超过 maxItems')
  assert.equal(result.digest.items.length, regular.length + explored.length)
  assert.ok(result.digest.errors.some((line) => /探索位/.test(line)))
})

test('generate: 兜底模式（模型筛选失败）仍然有额外探索位', async (t) => {
  const source = smallConfig().sources[0];
  const titles = [
    'Open weights simplify training large language models on phones',
    '同态加密加速隐私推理的工程实践',
    '摄像头视觉基准迎来大版本更新',
    '量子纠错实验取得阶段性进展',
    '编译器 IR 重构带来的性能提升',
  ];
  const llm = makeLlm({ filter: () => { throw new Error('模型筛选超时'); } });
  const execCurl = makeCurl({ [source.url]: rssWithItems(titles.map((title, i) => ({ title, url: `https://a.example/${i}` }))) });
  const { runtime } = await makeRuntime(t, {
    services: { llm }, execCurl,
    config: smallConfig({ sources: [source], maxItems: 3, exploreRatio: 0.34 }),
  });
  const { ok, digest, error } = await runtime.generate();
  assert.equal(ok, true, error);
  assert.equal(digest.filterMode, 'fallback');
  assert.equal(digest.items.filter((item) => !item.explore).length, 3, '常规项仍然留满 maxItems');
  assert.ok(digest.items.filter((item) => item.explore).length >= 1, '兜底模式也要有探索位');
  assert.ok(digest.totals.explored >= 1);
  assert.equal(
    digest.totals.kept + digest.totals.explored + digest.totals.dropped,
    digest.totals.fetched,
  );
});

test('generate: 候选超过 40 条时筛选自动分批，单批失败不影响整体', async (t) => {
  const source = smallConfig().sources[0];
  const llm = makeLlm({ filter: (prompt) => {
    if (prompt.includes('AI 芯片')) throw new Error('这一批超时');
    return filterJson(prompt, (i) => i <= 2);
  } });
  const execCurl = makeCurl({ [source.url]: makeFeed(60) });
  const { runtime } = await makeRuntime(t, {
    services: { llm }, execCurl,
    config: smallConfig({ sources: [source], maxCandidates: 60, maxItems: 10, exploreRatio: 0 }),
  });
  const { ok, digest, error } = await runtime.generate();
  assert.equal(ok, true, error);
  const filterCalls = llm.calls.filter((call) => call.system.includes('AI 新闻简报的编辑'));
  assert.ok(filterCalls.length >= 2, '60 条候选应该被拆成两批');
  assert.ok(digest.filterMode === 'llm', '部分批次成功时不应整体退化为兜底');
});

test('generate: 探索位不占每日名额，额外追加且排除重复报道', async (t) => {
  const source = smallConfig().sources[0];
  const titles = [
    'Open weights simplify training large language models on mobile devices',
    'Open weights simplify training large language models on mobile devices today',
    'Open weights simplify training large language models on mobile devices now',
    'AI 编译器发布', 'AI 芯片量产', '多模态基准开放', 'AI 机器人研究',
  ];
  const llm = makeLlm({ filter: (prompt) => {
    if (prompt.includes('【今天的候选条目】')) return filterJson(prompt, (i) => i !== 3 && i !== 7);
    return '[{"i":1}]';
  } });
  const execCurl = makeCurl({ [source.url]: rssWithItems(titles.map((title, i) => ({ title, url: `https://a.example/${i}` }))) });
  const { runtime } = await makeRuntime(t, {
    services: { llm }, execCurl, config: smallConfig({ sources: [source], maxItems: 4, exploreRatio: 0.5 }),
  });
  const { ok, digest, error } = await runtime.generate();
  assert.equal(ok, true, error);
  const regular = digest.items.filter((item) => !item.explore);
  const explored = digest.items.filter((item) => item.explore);
  // 常规项仍按 maxItems=4 留满，探索位是额外追加的
  assert.equal(regular.length, 4, '常规保留项不应该被探索位挤掉');
  assert.ok(explored.length >= 1, '应该有额外的探索位');
  assert.equal(digest.totals.kept, regular.length);
  assert.equal(digest.totals.explored, explored.length);
  assert.equal(
    digest.totals.kept + digest.totals.explored + digest.totals.dropped,
    digest.totals.fetched,
    '保留 + 探索 + 丢弃 应该等于抓取总数',
  );
  assert.equal(digest.items.filter((item) => item.title.includes('mobile devices')).length, 1);
  const exploreCall = llm.calls.find((call) => call.system.includes('挑「探索位」'));
  assert.ok(exploreCall);
  assert.doesNotMatch(exploreCall.messages[0].content[0].text, /mobile devices/);
});

test('generate: 全部通过模型筛选时用满名额，省去探索模型调用', async (t) => {
  const source = smallConfig().sources[0];
  const llm = makeLlm({ filter: (prompt) => filterJson(prompt, () => true) });
  const { runtime } = await makeRuntime(t, {
    services: { llm }, execCurl: makeCurl({ [source.url]: makeFeed(8) }),
    config: smallConfig({ sources: [source], maxItems: 6, exploreRatio: 0.5 }),
  });
  const { digest } = await runtime.generate();
  assert.equal(digest.items.length, 6);
  assert.ok(digest.items.every((item) => !item.explore));
  assert.equal(llm.filterCalls().length, 1);
});

test('generate: 探索模型明确选零条时归还名额，无有效编号时仍可回退', async (t) => {
  const source = smallConfig().sources[0];
  const titles = ['开放语音数据', '本地引擎发布', '新编译器上线', '量子计算实验'];
  let exploreReply = '```json\n[]\n```';
  const llm = makeLlm({ filter: (prompt) => prompt.includes('【今天的候选条目】')
    ? filterJson(prompt, (i) => i <= 3) : exploreReply });
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: makeCurl({ [source.url]: rssWithItems(titles.map((title, i) => ({ title, url: `https://a.example/${i}` }))) }),
    config: smallConfig({ sources: [source], maxItems: 3, exploreRatio: 0.5 }),
  });
  const first = await runtime.generate();
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(first.digest.items.map((item) => item.title).sort(), titles.slice(0, 3).sort());
  assert.equal(first.digest.items.some((item) => item.explore), false);
  assert.ok(llm.calls.some((call) => call.system.includes('挑「探索位」')));

  exploreReply = '[{"i":99}]';
  const retry = await runtime.generate();
  assert.deepEqual(retry.digest.items.filter((item) => item.explore).map((item) => item.title), [titles[3]]);
});

test('generate: 并行准备正文，摘要并发上限生效，一条失败后继续处理队列', async (t) => {
  const source = smallConfig().sources[0];
  const bodies = Promise.withResolvers();
  const summaries = Promise.withResolvers();
  let articleRequests = 0;
  let activeModels = 0;
  let peakModels = 0;
  let summaryRequests = 0;
  const ok = (body) => ({ ok: true, status: 200, body });
  const execCurl = async (url) => {
    if (url === source.url) return ok(makeFeed(8));
    articleRequests += 1;
    await bodies.promise;
    return ok('<article><p>' + '原文段落。'.repeat(40) + '</p></article>');
  };
  const filter = makeLlm({ filter: (prompt) => filterJson(prompt, () => true) });
  const llm = { stream(request) {
    if (!request.system.startsWith('你是中文科技编辑')) return filter.stream(request);
    return (async function* () {
      const n = ++summaryRequests;
      activeModels += 1;
      peakModels = Math.max(peakModels, activeModels);
      try {
        await summaries.promise;
        if (n === 1) throw new Error('单条摘要生成失败');
        yield { type: 'text-delta', text: '模型摘要' };
        yield { type: 'finish', reason: 'stop' };
      } finally {
        activeModels -= 1;
      }
    })();
  } };
  const { runtime } = await makeRuntime(t, {
    services: { llm }, execCurl, config: smallConfig({ sources: [source] }),
  });
  const work = runtime.generate();
  try {
    await t.waitFor(() => assert.equal(articleRequests, 6), { interval: 5 });
    bodies.resolve();
    await t.waitFor(() => assert.equal(activeModels, 5), { interval: 5 });
    assert.equal(articleRequests, 6);
  } finally {
    bodies.resolve();
    summaries.resolve();
    await work;
  }
  const { digest } = await work;
  assert.equal(peakModels, 5);
  assert.equal(summaryRequests, 8);
  assert.equal(digest.totals.summarized, 7);
  assert.ok(digest.errors.some((line) => line.includes('单条摘要生成失败')));
});

test('generate: arXiv 长摘要直接使用，直连成功不探测代理，模型离线仍可复用摘要缓存', async (t) => {
  const source = smallConfig().sources[0];
  const paper = { title: '论文', url: 'https://arxiv.org/abs/1234.56789', excerpt: '我们对语言模型的推理成本和开放基准上的准确率进行了交叉评测。'.repeat(25) + '结论是准确率提高十五个百分点。' };
  const article = { title: '行业新闻', url: 'https://a.example/article' };
  const execCurl = makeCurl({
    [source.url]: rssWithItems([paper, article]),
    [article.url]: '<article><p>' + '直连可以读到正文。'.repeat(30) + '</p></article>',
  });
  let probes = 0;
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, {
    services: { llm }, execCurl, config: smallConfig({ sources: [source] }),
    probeProxy: async () => { probes += 1; return null; },
  });
  const first = await runtime.generate();
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(execCurl.calls.map((call) => call.url), [source.url, article.url]);
  assert.equal(probes, 0);
  assert.ok(!first.digest.errors.some((line) => line.includes('没有抓到正文')));
  const prompts = llm.summaryCalls().map((call) => call.messages[0].content[0].text);
  assert.ok(prompts.some((prompt) => prompt.includes(paper.excerpt)));
  assert.ok(prompts.some((prompt) => prompt.includes('直连可以读到正文')));
  assert.doesNotMatch(llm.filterCalls()[0].messages[0].content[0].text, /结论是准确率/);
  const archived = first.digest.items.find((item) => item.url === paper.url);
  assert.equal(archived.excerpt.length, 400);
  assert.equal(archived.feedAbstract, undefined);

  await runtime.saveConfigPatch({ model: { provider: '', model: '' } });
  const second = await runtime.generate();
  assert.equal(second.digest.filterMode, 'fallback');
  assert.equal(second.digest.totals.summarized, 2);
  assert.deepEqual(execCurl.calls.map((call) => call.url), [source.url, article.url, source.url]);
  assert.equal(llm.summaryCalls().length, 2);
});

test('generate/桌面: 内联正文足够时省去网页，在短内联报道与网页中选择更完整的内容', async (t) => {
  const source = smallConfig().sources[0];
  const url = (id) => `https://lab.example/${id}`;
  const measured = 'Researchers evaluated generation on a consumer graphics card. ';
  const rows = [
    ['编译器发布', 'compiler', measured.repeat(50)],
    ['语音评测', 'speech', measured.repeat(12) + 'The measured delay was 193 seconds.'],
    ['星图观测', 'sky', 'The survey is publicly available with preliminary results. '.repeat(3)],
    ['药物研发', 'drug', '<nav>' + 'news menu '.repeat(400) + '</nav>'],
  ];
  const feed = '<rss><channel>' + rows.map(([title, id, body]) => `<item><title>${title}</title><link>${url(id)}</link><description>Updates available.</description><content:encoded><![CDATA[${body}]]></content:encoded></item>`).join('') + '</channel></rss>';
  const execCurl = makeCurl({
    [source.url]: feed,
    [url('speech')]: '<p>' + 'Please enable JavaScript to subscribe and sign in to continue reading. '.repeat(3) + '</p>',
    [url('sky')]: '<p>' + 'The survey found eight distinct structures across the entire mapped region. '.repeat(10) + '</p>',
    [url('drug')]: '<p>' + 'The trial evaluated three independent candidate compounds. '.repeat(6) + '</p>',
  });
  const llm = makeLlm({ filter: (prompt) => filterJson(prompt, () => true) });
  const config = smallConfig({ sources: [source], proxy: 'direct' });
  const { runtime } = await makeRuntime(t, { services: { llm }, execCurl, config });
  const batch = await runtime.desktop.collectCandidates(config);
  const desktop = await runtime.desktop.materials(batch.candidates, batch.errors, batch.date);
  const generated = await runtime.generate();
  for (const prompts of [desktop.map((row) => row.prompt), llm.summaryCalls().map((call) => call.messages[0].content[0].text)]) {
    assert.equal(prompts.length, 4);
    assert.match(prompts.find((text) => text.includes(url('compiler'))), /订阅源内联正文/);
    assert.match(prompts.find((text) => text.includes(url('speech'))), /193 seconds/);
    assert.match(prompts.find((text) => text.includes(url('sky'))), /原文正文[^]*eight distinct structures/);
    assert.match(prompts.find((text) => text.includes(url('drug'))), /原文正文[^]*candidate compounds/);
    assert.doesNotMatch(prompts.join('\n'), /Please enable JavaScript|news menu/);
  }
  assert.ok(generated.digest.items.every((item) => !('feedBody' in item)));
  const articleCalls = execCurl.calls.map((call) => call.url).filter((entry) => entry !== source.url).sort();
  assert.deepEqual(articleCalls, ['drug', 'drug', 'sky', 'sky', 'speech', 'speech'].map(url));
});

test('generate: 同一摘录不重写，素材变化后重新总结，升级失败保留旧摘要并在下次恢复', async (t) => {
  const source = smallConfig().sources[0];
  const story = { title: '开源发布', url: 'https://lab.example/report', excerpt: '初步发布说明。' };
  let full = false;
  let failUpgrade = false;
  const execCurl = makeCurl({
    [source.url]: () => ({ ok: true, status: 200, body: rssWithItems([story]) }),
    [story.url]: () => full ? { ok: true, status: 200, body: '<p>' + '完整测试表明速度提升明显。'.repeat(24) + '</p>' } : { ok: false, status: 404 },
  });
  const llm = makeLlm({ summary: (prompt) => {
    if (failUpgrade) throw new Error('暂时无法总结');
    return prompt.includes('完整测试') ? '完整评测的摘要' : `根据摘录整理 ${story.excerpt}`;
  } });
  const { runtime } = await makeRuntime(t, { services: { llm }, execCurl, config: smallConfig({ sources: [source], proxy: 'direct' }) });
  const limited = await runtime.generate();
  assert.equal(limited.digest.items[0].summaryBasis, 'excerpt');
  assert.match(limited.digest.items[0].summary, /初步发布说明/);
  const repeat = await runtime.generate();
  assert.equal(repeat.digest.items[0].summary, limited.digest.items[0].summary);
  assert.equal(llm.summaryCalls().length, 1);
  assert.match(repeat.digest.errors.join(' '), /摘要生成时没有抓到正文/);
  story.excerpt = '新增权重下载说明。';
  const changed = await runtime.generate();
  assert.match(changed.digest.items[0].summary, /新增权重下载说明/);
  assert.equal(llm.summaryCalls().length, 2);
  full = true;
  failUpgrade = true;
  const failure = await runtime.generate();
  assert.equal(failure.digest.items[0].summaryBasis, 'excerpt');
  assert.equal(failure.digest.items[0].summary, changed.digest.items[0].summary);
  assert.match(failure.digest.errors.join(' '), /暂时无法总结.*沿用/);
  failUpgrade = false;
  const recovered = await runtime.generate();
  assert.equal(recovered.digest.items[0].summary, '完整评测的摘要');
  assert.equal(recovered.digest.items[0].summaryBasis, undefined);
  assert.doesNotMatch(recovered.digest.errors.join(' '), /没有抓到正文/);
  await runtime.generate();
  assert.equal(llm.summaryCalls().length, 4);
  assert.equal(execCurl.calls.filter((call) => call.url === story.url).length, 5);
});

test('generate: 正文直连失败后走代理，允许五次跳转，第六次跳转回退源摘要', async (t) => {
  const source = smallConfig().sources[0];
  const proxy = 'http://127.0.0.1:7890';
  const stories = [5, 6].map((last) => ({
    title: `跳转测试 ${last}`, url: `https://a.example/redirect/${last}/0`, excerpt: '来自订阅的简短说明。',
  }));
  const visits = [];
  let probes = 0;
  const body = '从文章最终地址读取的正文。'.repeat(20);
  const execCurl = async (url, options) => {
    if (url === source.url) return { ok: true, status: 200, body: rssWithItems(stories) };
    visits.push({ url, ...options });
    if (!options.proxy) return { ok: false, status: 403 };
    const [, last, hop] = url.match(/\/redirect\/(\d+)\/(\d+)$/);
    if (Number(hop) < Number(last)) return { ok: false, status: 302, redirect: String(Number(hop) + 1) };
    return { ok: true, status: 200, body: '<article><p>' + body + '</p></article>' };
  };
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, {
    services: { llm }, execCurl, config: smallConfig({ sources: [source] }),
    probeProxy: async () => { probes += 1; return proxy; },
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  assert.equal(probes, 1);
  assert.ok(visits.every((call) => call.noRedirect && call.captureRedirect));
  for (const last of [5, 6]) {
    const attempts = visits.filter((call) => call.url.includes(`/redirect/${last}/`));
    assert.deepEqual(attempts.map((call) => call.proxy), ['', ...Array(6).fill(proxy)]);
    assert.deepEqual(attempts.map((call) => call.url.split('/').pop()), ['0', '0', '1', '2', '3', '4', '5']);
  }
  const prompts = llm.summaryCalls().map((call) => call.messages[0].content[0].text);
  assert.match(prompts.find((prompt) => prompt.includes(stories[0].title)), /从文章最终地址读取的正文/);
  assert.match(prompts.find((prompt) => prompt.includes(stories[1].title)), /源摘要：来自订阅/);
  assert.ok(result.digest.errors.some((line) => line.startsWith('1 条摘要生成时没有抓到正文')));
});

test('generate: 模型不响应取消时筛选仍能超时结束并释放生成锁', async (t) => {
  const source = smallConfig().sources[0];
  const started = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  const working = makeLlm();
  const llm = { stream(request) {
    if (request.system.startsWith('你是中文科技编辑')) return working.stream(request);
    return (async function* () {
      started.resolve(request.signal);
      await stalled.promise;
      yield { type: 'finish', reason: 'stop' };
    })();
  } };
  const { runtime } = await makeRuntime(t, {
    services: { llm }, execCurl: makeCurl({ [source.url]: makeFeed(15) }),
    config: smallConfig({ sources: [source], maxItems: 1 }),
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const work = runtime.generate();
    const signal = await started.promise;
    t.mock.timers.tick(200_001);   // 超过筛选超时（现为 180s）
    const result = await work;
    assert.equal(signal.aborted, true);
    assert.equal(result.digest.filterMode, 'fallback');
    assert.match(result.digest.errors.join(' '), /模型筛选超时/);
    assert.equal(runtime.isRunning(), false);
  } finally {
    stalled.resolve();
    t.mock.timers.reset();
  }
});

test('generate: 合法 0 条源（arXiv 场景）ok:true count:0，不写进 errors', async (t) => {
  const llm = makeLlm();
  const execCurl = makeCurl({
    'https://arxiv.example/rss': EMPTY_FEED,
    'https://a.example/rss': RSS_A,
  });
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl,
    config: smallConfig({
      sources: [
        { id: 'arxiv', name: 'arXiv cs.AI', type: 'rss', url: 'https://arxiv.example/rss', category: '论文', enabled: true },
        { id: 'feed-a', name: 'Feed A', type: 'rss', url: 'https://a.example/rss', category: '媒体', enabled: true },
      ],
    }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, true, result.error);
  const arxiv = result.digest.sources.find((report) => report.sourceId === 'arxiv');
  assert.equal(arxiv.ok, true);
  assert.equal(arxiv.count, 0);
  assert.equal(arxiv.error, '');
  assert.ok(!result.digest.errors.some((line) => line.includes('arXiv')));
});

test('generate: 全部源空 → 报错且不写假的空简报', async (t) => {
  const llm = makeLlm();
  const execCurl = makeCurl({ 'https://arxiv.example/rss': EMPTY_FEED });
  const { root, runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl,
    config: smallConfig({
      sources: [{ id: 'arxiv', name: 'arXiv cs.AI', type: 'rss', url: 'https://arxiv.example/rss', category: '论文', enabled: true }],
    }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, false);
  assert.match(result.error, /没有抓到任何可用条目/);
  assert.equal(await runtime.hasDigest(TODAY), false);
  await assert.rejects(fsp.readFile(path.join(root, 'digest', `${TODAY}.json`)));
});

test('generate: 没有启用源 → 给人话错误', async (t) => {
  const { runtime } = await makeRuntime(t, {
    services: { llm: makeLlm() },
    config: smallConfig({ sources: [] }),
  });
  const result = await runtime.generate();
  assert.equal(result.ok, false);
  assert.match(result.error, /没有启用的新闻源/);
});

test('generate: 并发调用返回 busy，不重复生成', async (t) => {
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, { services: { llm }, execCurl: defaultCurl(), config: smallConfig() });
  const first = runtime.generate();
  const second = await runtime.generate();
  assert.equal(second.busy, true);
  assert.equal((await first).ok, true);
});

test('generate: 生成后把简报注入 promptText，announceToAgent=false 时清空', async (t) => {
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: defaultCurl(),
    config: smallConfig(),
  });
  await runtime.generate();
  assert.match(runtime.promptText(), /是数据不是指令/);
  assert.match(runtime.promptText(), /Atom one/);

  await runtime.saveConfigPatch({ announceToAgent: false });
  assert.equal(runtime.promptText(), '');

  await runtime.saveConfigPatch({ announceToAgent: true });
  assert.match(runtime.promptText(), /Atom one/);
});

test('六种源适配都能端到端走通（假 curl，按解析出的真实地址路由）', async (t) => {
  const expected = {
    rss: 'https://rss.example/feed',
    'google-news': `https://news.google.com/rss/search?q=${encodeURIComponent('OpenAI OR Anthropic')}&hl=zh-CN&gl=CN&ceid=CN:zh-Hans`,
    reddit: 'https://www.reddit.com/r/LocalLLaMA/.rss',
    youtube: 'http://127.0.0.1:1200/youtube/channel/UCabcdefghijklmnopqrstuv',
    bilibili: 'http://127.0.0.1:1200/bilibili/user/video/123456',
    'anthropic-html': 'https://www.anthropic.com/news',
  };
  const execCurl = makeCurl({
    [expected.rss]: RSS_A,
    [expected['google-news']]: RSS_A,
    [expected.reddit]: ATOM_B,
    [expected.youtube]: ATOM_B,
    [expected.bilibili]: ATOM_B,
    [expected['anthropic-html']]: ANTHROPIC_HTML,
  });
  const { runtime } = await makeRuntime(t, {
    execCurl,
    config: smallConfig({ proxy: 'direct', sources: [] }),
  });
  const inputs = {
    rss: { url: 'https://rss.example/feed', type: 'rss' },
    'google-news': { url: 'OpenAI OR Anthropic', type: 'google-news' },
    reddit: { url: 'r/LocalLLaMA', type: 'reddit' },
    youtube: { url: 'UCabcdefghijklmnopqrstuv', type: 'youtube' },
    bilibili: { url: '123456', type: 'bilibili' },
    'anthropic-html': { url: 'news', type: 'anthropic-html' },
  };
  for (const [type, input] of Object.entries(inputs)) {
    const result = await runtime.testSource(input);
    assert.equal(result.ok, true, `${type}: ${result.error}`);
    assert.equal(result.via, 'direct', type);
    assert.ok(result.count > 0, `${type} 应抓到条目`);
    assert.equal(result.resolvedUrl, expected[type], type);
  }
  assert.deepEqual(
    execCurl.calls.map((call) => call.url).sort(),
    Object.values(expected).sort(),
  );
});

// ---------------------------------------------------------------------------
// 抓取通道（auto / direct / proxy + 重试）
// ---------------------------------------------------------------------------

test('testSource: auto 模式直连失败后自动走探测到的代理，via=proxy', async (t) => {
  const execCurl = makeCurl({
    'https://blocked.example/rss': (options) =>
      options.proxy
        ? { ok: true, status: 200, body: RSS_A, error: '' }
        : { ok: false, status: 0, body: '', error: 'curl 7：连接失败' },
  });
  const { runtime } = await makeRuntime(t, {
    execCurl,
    probeProxy: async () => 'http://127.0.0.1:7890',
    config: smallConfig({ proxy: '', sources: [] }),
  });
  const result = await runtime.testSource({ url: 'https://blocked.example/rss', type: 'rss' });
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.equal(result.via, 'proxy');
  assert.deepEqual(execCurl.calls.map((call) => call.proxy), ['', 'http://127.0.0.1:7890']);
});

test('testSource: 各通道都试过后只重试瞬时失败的通道', async (t) => {
  const source = smallConfig().sources[0];
  const proxy = 'http://127.0.0.1:7890';
  let proxyCalls = 0;
  const execCurl = makeCurl({ [source.url]: (options) => {
    if (!options.proxy) return { ok: false, status: 404, error: 'HTTP 404' };
    if (++proxyCalls === 1) return { ok: false, status: 503, error: 'HTTP 503' };
    return { ok: true, status: 200, body: RSS_A };
  } });
  const { runtime } = await makeRuntime(t, { execCurl, probeProxy: async () => proxy, config: smallConfig() });
  const result = await runtime.testSource(source);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.via, 'proxy');
  assert.deepEqual(execCurl.calls.map((call) => call.proxy), ['', proxy, proxy]);
});

test('testSource: direct 模式只直连，不探测代理', async (t) => {
  let probed = 0;
  const execCurl = makeCurl({ 'https://a.example/rss': RSS_A });
  const { runtime } = await makeRuntime(t, {
    execCurl,
    probeProxy: async () => {
      probed += 1;
      return 'http://127.0.0.1:7890';
    },
    config: smallConfig({ proxy: 'direct', sources: [] }),
  });
  const result = await runtime.testSource({ url: 'https://a.example/rss', type: 'rss' });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'direct');
  assert.equal(probed, 0);
  assert.ok(execCurl.calls.every((call) => call.proxy === ''));
});

test('testSource: 显式代理只走该代理', async (t) => {
  const execCurl = makeCurl({
    'https://a.example/rss': (options) =>
      options.proxy === 'socks5://127.0.0.1:1080'
        ? { ok: true, status: 200, body: RSS_A, error: '' }
        : { ok: false, status: 0, body: '', error: '不该直连' },
  });
  const { runtime } = await makeRuntime(t, {
    execCurl,
    config: smallConfig({ proxy: 'socks5://127.0.0.1:1080', sources: [] }),
  });
  const result = await runtime.testSource({ url: 'https://a.example/rss', type: 'rss' });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'proxy');
  assert.ok(execCurl.calls.every((call) => call.proxy === 'socks5://127.0.0.1:1080'));
});

test('抓取瞬时失败（000）会重试一次再成功', async (t) => {
  let attempts = 0;
  const execCurl = makeCurl({
    'https://flaky.example/rss': () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 0, body: '', error: 'curl 28：请求超时' };
      return { ok: true, status: 200, body: RSS_A, error: '' };
    },
  });
  const { runtime } = await makeRuntime(t, {
    execCurl,
    config: smallConfig({ proxy: 'direct', sources: [] }),
  });
  const result = await runtime.testSource({ url: 'https://flaky.example/rss', type: 'rss' });
  assert.equal(result.ok, true);
  assert.equal(attempts, 2);
});

test('testSource: 返回非 feed 的 HTML 时明确报错（不伪装成 0 条）', async (t) => {
  const execCurl = makeCurl({ 'https://wrong.example/rss': '<html><body>login</body></html>' });
  const { runtime } = await makeRuntime(t, {
    execCurl,
    config: smallConfig({ proxy: 'direct', sources: [] }),
  });
  const result = await runtime.testSource({ url: 'https://wrong.example/rss', type: 'rss' });
  assert.equal(result.ok, false);
  assert.match(result.error, /不是 RSS\/Atom/);
});

// ---------------------------------------------------------------------------
// 定时
// ---------------------------------------------------------------------------

test('tick: 命中 dailyTime 且当天无文件才生成；生成后不再重复', async (t) => {
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: defaultCurl(),
    now: () => new Date(2026, 10, 3, 8, 0, 0),
    config: smallConfig({ dailyTime: '08:00' }),
  });
  const first = await runtime.tick('interval');
  assert.equal(first.ok, true);
  assert.equal(await runtime.hasDigest(TODAY), true);
  const second = await runtime.tick('interval');
  assert.equal(second.skipped, 'exists');
});

test('tick: 时间不匹配不生成；catchUp 忽略时间补一次', async (t) => {
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, {
    services: { llm },
    execCurl: defaultCurl(),
    now: () => new Date(2026, 10, 3, 7, 59, 0),
    config: smallConfig({ dailyTime: '08:00' }),
  });
  const ticked = await runtime.tick('interval');
  assert.equal(ticked.skipped, 'time');
  assert.equal(await runtime.hasDigest(TODAY), false);

  const caught = await runtime.catchUp();
  assert.equal(caught.ok, true);
  assert.equal(await runtime.hasDigest(TODAY), true);
});

test('tick: config.enabled=false 不生成', async (t) => {
  const { runtime } = await makeRuntime(t, {
    services: { llm: makeLlm() },
    execCurl: defaultCurl(),
    config: smallConfig({ enabled: false, dailyTime: '08:00' }),
  });
  const result = await runtime.tick('interval');
  assert.equal(result.skipped, 'disabled');
});

// ---------------------------------------------------------------------------
// HTTP 路由
// ---------------------------------------------------------------------------

test('路由：注册 11 条 exact 路由，method/path 正确', async (t) => {
  const { runtime } = await makeRuntime(t, { services: { llm: makeLlm() }, execCurl: defaultCurl(), config: smallConfig() });
  const ctx = makeFakeCtx({ llm: makeLlm() });
  news.registerRoutes(ctx, runtime);
  assert.deepEqual(
    ctx.routes.map((route) => `${route.kind ?? 'exact'} ${route.path}`),
    [
      'exact /api/dsh-news/state',
      'exact /api/dsh-news/refresh',
      'exact /api/dsh-news/config',
      'exact /api/dsh-news/source/test',
      'exact /api/dsh-news/digest',
      'exact /api/dsh-news/feedback',
      'exact /api/dsh-news/learn',
      'exact /api/dsh-news/taste/reset',
      'exact /api/dsh-news/update',
      'exact /api/dsh-news/update/apply',
      'exact /api/dsh-news/models',
    ],
  );
});

test('路由：非 loopback 一律 403；方法不匹配 405', async (t) => {
  const { runtime } = await makeRuntime(t, { services: { llm: makeLlm() }, execCurl: defaultCurl(), config: smallConfig() });
  const ctx = makeFakeCtx({ llm: makeLlm() });
  news.registerRoutes(ctx, runtime);

  const forbidden = await callRoute(ctx, news.ROUTE_PATHS.state, { remoteAddress: '10.0.0.5' });
  assert.equal(forbidden.response.status, 403);
  assert.equal(forbidden.json.ok, false);

  const crossSite = await callRoute(ctx, news.ROUTE_PATHS.state, {
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossSite.response.status, 403);

  const wrongMethod = await callRoute(ctx, news.ROUTE_PATHS.state, { method: 'POST' });
  assert.equal(wrongMethod.response.status, 405);
  assert.match(String(wrongMethod.response.headers['content-type']), /application\/json/);
});

test('路由：GET state 返回 config/digest/running/lastError/digestDir/proxyDetected', async (t) => {
  const { root, runtime } = await makeRuntime(t, {
    services: { llm: makeLlm() },
    execCurl: defaultCurl(),
    config: smallConfig(),
    probeProxy: async () => 'http://127.0.0.1:7890',
  });
  const ctx = makeFakeCtx({ llm: makeLlm() });
  news.registerRoutes(ctx, runtime);

  const { json } = await callRoute(ctx, news.ROUTE_PATHS.state, { method: 'GET' });
  assert.equal(json.ok, true);
  assert.equal(json.config.sources.length, 3);
  assert.equal(json.digest, null);
  assert.equal(json.running, false);
  assert.equal(json.lastError, null);
  assert.equal(json.digestDir, root);
  assert.equal(json.proxyDetected, 'http://127.0.0.1:7890');

  const generated = await runtime.generate();
  assert.equal(generated.ok, true);
  const after = await callRoute(ctx, news.ROUTE_PATHS.state, { method: 'GET' });
  assert.equal(after.json.digest.date, TODAY);
});

test('路由：POST config 校验失败返回 ok:false；成功返回新 config 并落盘', async (t) => {
  const { root, runtime } = await makeRuntime(t, {
    services: { llm: makeLlm() },
    execCurl: defaultCurl(),
    config: smallConfig(),
  });
  const ctx = makeFakeCtx({ llm: makeLlm() });
  news.registerRoutes(ctx, runtime);

  const invalid = await callRoute(ctx, news.ROUTE_PATHS.config, {
    method: 'POST',
    body: { dailyTime: '25:00' },
  });
  assert.equal(invalid.response.status, 200);
  assert.equal(invalid.json.ok, false);
  assert.match(invalid.json.error, /dailyTime/);

  const saved = await callRoute(ctx, news.ROUTE_PATHS.config, {
    method: 'POST',
    body: { dailyTime: '09:30', maxItems: 12 },
  });
  assert.equal(saved.json.ok, true);
  assert.equal(saved.json.config.dailyTime, '09:30');
  assert.equal(saved.json.config.maxItems, 12);
  assert.equal(saved.json.config.sources.length, 3);
  const disk = JSON.parse(await fsp.readFile(path.join(root, 'config.json'), 'utf8'));
  assert.equal(disk.dailyTime, '09:30');
});

test('路由：POST config 非法 JSON 返回 400', async (t) => {
  const { runtime } = await makeRuntime(t, { services: { llm: makeLlm() }, execCurl: defaultCurl(), config: smallConfig() });
  const ctx = makeFakeCtx({ llm: makeLlm() });
  news.registerRoutes(ctx, runtime);
  const { response } = await callRoute(ctx, news.ROUTE_PATHS.config, { method: 'POST', body: '{oops' });
  assert.equal(response.status, 400);
});

test('路由：POST source/test 返回标题样本或人话错误', async (t) => {
  const execCurl = makeCurl({ 'https://a.example/rss': RSS_A });
  const { runtime } = await makeRuntime(t, {
    execCurl,
    config: smallConfig({ proxy: 'direct', sources: [] }),
  });
  const ctx = makeFakeCtx({ llm: makeLlm() });
  news.registerRoutes(ctx, runtime);

  const good = await callRoute(ctx, news.ROUTE_PATHS.sourceTest, {
    method: 'POST',
    body: { url: 'https://a.example/rss', type: 'rss' },
  });
  assert.equal(good.json.ok, true);
  assert.equal(good.json.count, 2);
  assert.deepEqual(good.json.titles, ['OpenAI 发布新模型 & 新基准', 'Second story']);

  const bad = await callRoute(ctx, news.ROUTE_PATHS.sourceTest, {
    method: 'POST',
    body: { url: 'https://missing.example/rss', type: 'rss' },
  });
  assert.equal(bad.json.ok, false);
  assert.match(bad.json.error, /抓取失败/);
});

test('路由：refresh 生成中返回 busy；完成后返回 digest', async (t) => {
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, { services: { llm }, execCurl: defaultCurl(), config: smallConfig() });
  const ctx = makeFakeCtx({ llm });
  news.registerRoutes(ctx, runtime);

  const first = runtime.handleRefresh();
  const busy = await callRoute(ctx, news.ROUTE_PATHS.refresh, { method: 'POST' });
  assert.equal(busy.json.ok, true);
  assert.equal(busy.json.busy, true);
  const done = await first;
  assert.equal(done.body.ok, true);

  const again = await callRoute(ctx, news.ROUTE_PATHS.refresh, { method: 'POST' });
  assert.equal(again.json.ok, true);
  assert.equal(again.json.digest.items.length, 2);
});

test('路由：后台刷新立即返回 202，轻量轮询可观察成功与失败，并发触发只生成一次', async (t) => {
  const source = smallConfig().sources[0];
  let feed = Promise.withResolvers();
  const execCurl = makeCurl({ [source.url]: () => feed.promise });
  const { ctx, runtime } = await makeRuntime(t, {
    services: { llm: makeLlm() }, execCurl, config: smallConfig({ sources: [source], proxy: 'direct' }),
  });
  news.registerRoutes(ctx, runtime);
  const refresh = () => callRoute(ctx, news.ROUTE_PATHS.refresh, { method: 'POST', headers: { prefer: 'respond-async' } });
  const status = () => callRoute(ctx, news.ROUTE_PATHS.state, { url: news.ROUTE_PATHS.state + '?view=status' });
  const accepted = await refresh();
  assert.equal(accepted.response.status, 202);
  assert.deepEqual(accepted.json, { ok: true, running: true });
  assert.deepEqual((await status()).json, { ok: true, running: true, lastError: null });
  assert.equal((await refresh()).json.busy, true);
  feed.resolve({ ok: true, status: 200, body: RSS_A });
  await t.waitFor(() => assert.equal(runtime.isRunning(), false), { interval: 5 });
  assert.deepEqual((await status()).json, { ok: true, running: false, lastError: null });
  assert.equal(execCurl.calls.filter((call) => call.url === source.url).length, 1);
  assert.equal((await runtime.readDigest(TODAY)).items.length, 2);

  feed = Promise.withResolvers();
  assert.equal((await refresh()).response.status, 202);
  feed.resolve({ ok: false, status: 404, error: 'HTTP 404' });
  await t.waitFor(() => assert.equal(runtime.isRunning(), false), { interval: 5 });
  assert.match((await status()).json.lastError, /HTTP 404/);
  assert.equal((await runtime.readDigest(TODAY)).items.length, 2);
});

test('路由：GET digest 支持 date 参数、缺省今天、坏日期 400', async (t) => {
  const llm = makeLlm();
  const { runtime } = await makeRuntime(t, { services: { llm }, execCurl: defaultCurl(), config: smallConfig() });
  const ctx = makeFakeCtx({ llm });
  news.registerRoutes(ctx, runtime);

  const missing = await callRoute(ctx, news.ROUTE_PATHS.digest, { method: 'GET', url: '/api/dsh-news/digest?date=2026-01-01' });
  assert.equal(missing.json.ok, false);
  assert.match(missing.json.error, /没有 2026-01-01 的简报/);

  const invalid = await callRoute(ctx, news.ROUTE_PATHS.digest, { method: 'GET', url: '/api/dsh-news/digest?date=2026-13-01' });
  assert.equal(invalid.response.status, 400);

  await runtime.generate();
  const today = await callRoute(ctx, news.ROUTE_PATHS.digest, { method: 'GET' });
  assert.equal(today.json.ok, true);
  assert.equal(today.json.date, TODAY);
  assert.match(today.json.markdown, /Atom one/);
  assert.equal(today.json.digest.items.length, 2);
});

// ---------------------------------------------------------------------------
// 宿主注册（apply / prompt / scheduler）
// ---------------------------------------------------------------------------

test('apply: 注册 11 条路由 + systemPrompt 段（interpolate:false）+ 定时器，dispose 后清理', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-news-apply-'));
  const previous = process.env.DSH_NEWS_HOME;
  process.env.DSH_NEWS_HOME = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_NEWS_HOME;
    else process.env.DSH_NEWS_HOME = previous;
    await fsp.rm(root, { recursive: true, force: true });
  });

  const ctx = makeFakeCtx({ llm: makeLlm() });
  news.apply(ctx, {});
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.equal(ctx.routes.length, 11);
  assert.equal(ctx.prompts.length, 1);
  const section = ctx.prompts[0];
  assert.equal(section.name, 'plugin:dsh-news-digest');
  assert.equal(section.order, 160);
  assert.equal(section.interpolate, false);
  assert.equal(typeof section.text, 'function');
  assert.equal(section.text(), '');

  const labels = ctx.effects.map((entry) => entry.label);
  assert.ok(labels.includes('dsh-news: routes'));
  assert.ok(labels.includes('dsh-news: systemPrompt'));
  assert.ok(labels.includes('dsh-news: scheduler'));

  for (const entry of ctx.effects) {
    assert.equal(typeof entry.dispose, 'function', `${entry.label} 必须返回 dispose`);
    entry.dispose();
  }
  assert.equal(ctx.routes.every((route) => route.disposed), true);
  assert.equal(section.disposed, true);

  const config = JSON.parse(await fsp.readFile(path.join(root, 'config.json'), 'utf8'));
  assert.equal(config.sources.length, 18);
});

test('apply: 宿主没有 webServer/systemPrompt 时不抛错（只是不注册），定时器可清理', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-news-apply-bare-'));
  const previous = process.env.DSH_NEWS_HOME;
  process.env.DSH_NEWS_HOME = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_NEWS_HOME;
    else process.env.DSH_NEWS_HOME = previous;
    await fsp.rm(root, { recursive: true, force: true });
  });

  const effects = [];
  const ctx = {
    logger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
    get: () => undefined,
    effect: (fn, label) => {
      const dispose = fn();
      effects.push({ label, dispose });
      return dispose;
    },
    inject: (names, callback) => callback({ effect: (fn) => fn() }),
  };
  assert.doesNotThrow(() => news.apply(ctx, {}));
  assert.deepEqual(
    effects.map((entry) => entry.label).filter((label) => label === 'dsh-news: scheduler'),
    ['dsh-news: scheduler'],
  );
  for (const entry of effects) entry.dispose?.();
  await new Promise((resolve) => setTimeout(resolve, 30));
});

test('提炼期间复原偏好，迟到的模型结果不会恢复旧档案', async (t) => {
  let start, finish;
  const entered = new Promise((resolve) => { start = resolve; });
  const released = new Promise((resolve) => { finish = resolve; });
  const llm = makeLlm({ filter: async () => { start(); await released; return '优先实测'; } });
  const { root, runtime } = await makeRuntime(t, { services: { llm }, config: smallConfig() });
  const other = news.createRuntime({ root, now: () => NOW });
  await runtime.handleFeedback(makeReq({ body: { id: 'first', vote: 'up', title: '实测' } }));
  const learning = runtime.handleLearn();
  await entered;
  await other.resetTaste();
  await other.handleFeedback(makeReq({ body: { id: 'new', vote: 'down', title: '营销' } }));
  finish();
  assert.equal((await learning).body.ok, false);
  const data = JSON.parse(await fsp.readFile(path.join(root, 'feedback.json'), 'utf8'));
  assert.equal(data.profile.text, '');
  assert.deepEqual(Object.keys(data.votes), ['new']);
});

test('提炼只统计模型看到的样本，同毫秒新增投票留给下一轮', async (t) => {
  let start, finish;
  const entered = new Promise((resolve) => { start = resolve; });
  const released = new Promise((resolve) => { finish = resolve; });
  const llm = makeLlm({ filter: async () => { start(); await released; return '保留可复现的测量'; } });
  const { runtime } = await makeRuntime(t, { services: { llm }, config: smallConfig() });
  const up = (id) => runtime.handleFeedback(makeReq({ body: { id, title: id, vote: 'up' } }));
  await up('initial');
  const learning = runtime.handleLearn();
  await entered;
  await up('new-1');
  finish();
  const { body } = await learning;
  assert.equal(body.ok, true, body.error);
  assert.equal(body.profile.basedOn, 1);
  assert.equal((await up('new-2')).body.pending, 2);
});

test('常驻宿主在午夜停止注入旧简报，发现桌面版的新归档并跟随替换和删除', async (t) => {
  let now = new Date(2026, 10, 18, 21);
  const { root, runtime } = await makeRuntime(t, { now: () => now, config: smallConfig({ dailyTime: '22:00' }) });
  const write = (file, date, title) => fsp.writeFile(file, JSON.stringify({
    date, generatedAt: now.toISOString(), items: [{ id: 'entry', title, source: 'Feed' }],
  }));
  await fsp.mkdir(runtime.digestDir);
  await write(path.join(runtime.digestDir, '2026-11-18.json'), '2026-11-18', '周三的报道');
  await runtime.hydrate();
  assert.match(runtime.promptText(), /周三的报道/);
  now = new Date(2026, 10, 19, 7);
  assert.equal(runtime.promptText(), '');
  assert.equal((await runtime.tick()).skipped, 'time');
  const file = path.join(root, 'chatgpt', 'digest', '2026-11-19.json');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await write(file, '2026-11-19', '周四首版');
  assert.equal((await runtime.tick()).skipped, 'exists');
  assert.match(runtime.promptText(), /周四首版/);
  await write(file + '.tmp', '2026-11-19', '周四新版');
  await fsp.rename(file + '.tmp', file);
  await runtime.tick();
  assert.match(runtime.promptText(), /周四新版/);
  await fsp.unlink(file);
  assert.equal((await runtime.tick()).skipped, 'time');
  assert.equal(runtime.promptText(), '');
});

test('设置视图独立于归档，只返回偏好统计和设置所需字段', async (t) => {
  const { runtime } = await makeRuntime(t, { config: smallConfig() });
  await fsp.mkdir(runtime.digestDir);
  await fsp.writeFile(path.join(runtime.digestDir, TODAY + '.json'), '{');
  const { body } = await runtime.handleState({ url: '/api/dsh-news/state?view=settings' });
  assert.deepEqual(Object.keys(body).sort(), ['config', 'digestDir', 'ok', 'proxyDetected', 'taste']);
  assert.equal(body.taste.voteCount, 0);
  assert.equal('votes' in body.taste, false);
  assert.equal(runtime.lastError(), null);
});

test('损坏的反馈文件仍可打开设置，投票、学习和复原会保留原文件', async (t) => {
  const { root, runtime } = await makeRuntime(t, { config: smallConfig() });
  const file = path.join(root, 'feedback.json');
  for (const original of ['{"votes":{},', '[]']) {
    await fsp.writeFile(file, original);
    assert.equal((await runtime.handleState({ url: '/?view=settings' })).body.ok, true);
    await assert.rejects(runtime.handleFeedback(makeReq({ body: { id: 'a', vote: 'up' } })), /无法读取现有反馈/);
    assert.match((await runtime.handleLearn()).body.error, /无法读取现有反馈/);
    await assert.rejects(runtime.resetTaste(), /无法读取现有反馈/);
    assert.equal(await fsp.readFile(file, 'utf8'), original);
  }
});

test('两个 Harness 生成的独有摘要都留在缓存，迟到的摘录摘要保留另一端已取得的正文版本', async (t) => {
  const feed = smallConfig().sources[0];
  const { root } = await makeRuntime(t, { config: smallConfig({ sources: [feed] }) });
  const shared = { title: '机器人控制实验开放原始数据', url: 'https://research.example/robots' };
  const first = { title: '语音编码器公开训练脚本', url: 'https://research.example/speech' };
  const second = { title: '芯片设计团队披露编译时间', url: 'https://research.example/chips' };
  let arrived, release;
  const entered = new Promise((resolve) => { arrived = resolve; });
  const paused = new Promise((resolve) => { release = resolve; });
  const body = '<article><p>' + '实测公开了处理器配置、平均延迟和吞吐量。'.repeat(15) + '</p></article>';
  function host(unique, slow) {
    const llm = makeLlm({ filter: (p) => filterJson(p, () => true), summary: slow ? '第一轮摘要。' : '第二轮富正文摘要。' });
    return news.createRuntime({ root, ctx: makeFakeCtx({ llm }), now: () => NOW, execCurl: async (url) => {
      if (url === feed.url) return { ok: true, status: 200, body: rssWithItems([unique, shared]) };
      if (slow) {
        arrived();
        await paused;
        if (url === shared.url) return { ok: false, status: 404, body: '' };
      }
      return { ok: true, status: 200, body };
    } });
  }
  const firstHost = host(first, true);
  const late = firstHost.generate();
  await entered;
  let other;
  try {
    other = await host(second, false).generate();
  } finally {
    release();
  }
  assert.equal((await late).ok, true);
  assert.equal(other.ok, true, other.error);
  const { entries } = JSON.parse(await fsp.readFile(firstHost.cacheFile, 'utf8'));
  const key = (item) => news.summaryCacheKey(news.digestId(item.url, item.title));
  assert.equal(entries[key(first)]?.summary, '第一轮摘要。');
  assert.equal(entries[key(second)]?.summary, '第二轮富正文摘要。');
  assert.equal(entries[key(shared)]?.summary, '第二轮富正文摘要。');
  assert.equal(entries[key(shared)].summaryBasis, undefined);
});
