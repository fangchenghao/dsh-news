import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { waitWithSignal } from '../../../quota-agent.mjs';
import {
  buildQuotaPrompt, extractJsonPayload, normalizeUrl, oneLine, parseProxyMode, parseQuotaVerdict,
  redactSecrets, truncate, unknownQuotaVerdict,
} from '../../../runtime.mjs';

const execute = promisify(execFile);
const MAX_CHECK_MS = 5 * 60_000;
const MAX_LINKS = 4;

function quotaPrompt(watch, date, discoveryUrls) {
  const { system } = buildQuotaPrompt(watch.topic, [], date);
  return [
    `你是 ${date} 日报的额度调查员。先用内置联网搜索独立核查。把官方原帖和社区转述的针对性查询合在一次搜索里。仅在缺少注明日期的证据时再补查一次，然后完成日报所需的 JSON。`,
    system,
    watch.maxAgeDays > 0 ? `只以最近 ${watch.maxAgeDays} 天发布的资料支持新消息。` : '',
    discoveryUrls.length ? '优先核对这些公共入口，检索转述时看近期讨论正文：\n' + discoveryUrls.join('\n') : '',
    watch.domains.length ? `站点查询限定在 ${watch.domains.join('、')}。人物转述可跨站核查。` : '',
    `可选官方、社区查询：${watch.queries.join('；')}。可选人物查询：${watch.openQueries.join('；')}。任选或改写。`,
    `给出最多 ${MAX_LINKS} 条证据。若结论依据随附的原文，请把该条材料的 url 原样填入 evidence，不要替换成其提及的个人主页、搜索页或猜测的原帖地址。每一项写明链接支持什么。没有新预告但查到了相关材料也要附链接。`,
    '最终仅输出一个 JSON 对象。announced、resetCards、official 三个字段都填布尔值。没有独立的发卡证据时 resetCards 填 false。resetAt 不明确时填空字符串。evidence 各项形如 {"url":"完整公开网址","note":"依据说明"}。',
  ].filter(Boolean).map(redactSecrets).join('\n\n');
}

/** 一次 exec 对应一个全新的、只读的临时会话。提示仅经标准输入传入。 */
export async function runCodexQuotaAgent({ prompt, leads, signal, proxy, onLine }) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'dsh-quota-'));
  try {
    const env = { ...process.env };
    delete env.CODEX_THREAD_ID;
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      if (proxy) env[key] = proxy;
      else if (proxy === '') delete env[key];
    }
    const opts = { cwd, env, signal, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024, windowsHide: true };
    const limits = ['-c', 'features={shell_tool=false,apps=false,plugins=false,hooks=false,multi_agent=false,multi_agent_v2=false}'];
    // 保留用户的模型、服务地址与登录方式。只读取本地 MCP 清单的名称，并在本次会话关闭外部工具。
    const listing = await execute('codex', [...limits, 'mcp', 'list', '--json'], opts);
    const servers = JSON.parse(listing.stdout).filter((server) => server.enabled !== false);
    if (servers.length) {
      const entries = servers.map((server) => JSON.stringify(server.name) + '={enabled=false}');
      limits.push('-c', 'mcp_servers={' + entries.join(',') + '}');
    }
    const request = execute('codex', [
      ...limits, '--search', '--ask-for-approval', 'never',
      'exec', '--ephemeral', '--sandbox', 'read-only',
      '--skip-git-repo-check', '--json', '-',
    ], opts);
    // 立即记录会话身份和实际查询。即使最后一步超时，也能追溯本次已做的调查。
    const lines = createInterface({ input: request.child.stdout, crlfDelay: Infinity });
    lines.on('line', onLine);
    // CLI 不存在或提前退出时，stdin 会关掉；有用的失败状态来自子进程。
    request.child.stdin.on('error', () => {});
    try {
      const sendPrompt = Promise.resolve(leads).then((material) => {
        request.child.stdin.end(material ? prompt + '\n\n' + material : prompt);
      });
      await Promise.all([request, sendPrompt]);
      return {};
    } finally {
      lines.close();
    }
  } catch (error) {
    const issue = error.code === 'ENOENT' ? '本机找不到 Codex CLI'
      : 'Codex CLI 未能完成联网调查，请检查 CLI 登录和网络';
    // MCP 配置和 CLI 的 stderr 可能包含账号或代理细节，不进入调查结果。
    return { issue };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function observeLine(turn, line) {
  if (!line.trim()) return;
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (!event) return;
  if (event.type === 'thread.started' && /^[\w-]{1,100}$/.test(event.thread_id ?? '')) {
    turn.sessionId = event.thread_id;
  }
  if (event.type === 'turn.completed') turn.completed = true;
  if (event.type === 'turn.failed') turn.completed = false;
  const item = event.item;
  if (event.type !== 'item.completed' || !item) return;
  if (item.type === 'agent_message' && typeof item.text === 'string' && item.phase !== 'commentary') turn.text = item.text;
  if (item.type !== 'web_search' || item.status === 'failed' || item.error) return;
  // exec 较早的输出格式只有 query；open_page / find_in_page 本身不算执行了搜索。
  const action = item.action;
  if (action ? action.type !== 'search' : typeof item.query !== 'string' || !item.query.trim()) return;
  turn.searched = true;
  turn.text = '';
  const values = [item.query, action?.query, ...(Array.isArray(action?.queries) ? action.queries : [])];
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) turn.queries.add(truncate(redactSecrets(oneLine(value)), 240));
  }
}

export async function investigateDesktopQuota(runtime, config, start, ownerSignal, errors, runAgent = runCodexQuotaAgent) {
  const watch = config.quotaWatch;
  const { date, at } = start;
  const duration = Math.min(MAX_CHECK_MS, config.budgetMinutes * 60_000);
  const deadline = at.getTime() + duration;
  const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - runtime.desktop.now().getTime())));
  const signal = AbortSignal.any([ownerSignal, timeout]);
  const search = runtime.desktop.createQuotaSearch(config, null, { date, deadline, signal }, errors);
  const turn = { queries: new Set(), searched: false, completed: false };
  const onLine = (line) => observeLine(turn, line);
  let verdict, issue;
  // 与 Agent 并行读取公开来源。即使 CLI 连不上，本期也能保留下独立取得的线索。
  const seed = search.seed().catch(() => {});
  const leadWaitMs = Math.max(1, Math.min(15_000, Math.floor((deadline - runtime.desktop.now().getTime()) / 8)));
  const availableLeads = AbortSignal.any([signal, AbortSignal.timeout(leadWaitMs)]);
  const leads = waitWithSignal(search.priority(), availableLeads).catch(() => search.sources()).then((sources) => {
    if (!sources.length) return '';
    return '以下是本次直接读取的来源与正文。请用一次联网搜索交叉核对。若原帖仍不可读，使用已获取的正文和日期注明转述，随即给出 JSON。\n'
      + buildQuotaPrompt(watch.topic, sources.slice(0, MAX_LINKS), date).prompt;
  });
  async function investigate() {
    const channel = parseProxyMode(config.proxy);
    const proxy = channel.mode === 'auto' ? await runtime.detectProxy() : channel.mode === 'proxy' ? channel.url : '';
    signal.throwIfAborted();
    const response = await runAgent({ prompt: quotaPrompt(watch, date, search.discoveryUrls()), leads, signal, proxy, onLine });
    if (response.stdout) response.stdout.split('\n').forEach(onLine);
    signal.throwIfAborted();
    if (response.issue) issue = response.issue;
    else if (!turn.completed || !turn.text) issue = 'Codex 调查没有返回完整结论';
    else if (!turn.searched) issue = '本次没有观察到 Codex 执行联网搜索';
    else {
      const proposed = extractJsonPayload(turn.text.slice(turn.text.indexOf('{'), turn.text.lastIndexOf('}') + 1));
      const evidence = Array.isArray(proposed?.evidence) ? proposed.evidence : [];
      const urls = [...new Set(evidence.map((entry) => typeof entry === 'string' ? entry : entry?.url)
        .filter((url) => typeof url === 'string' && url))].slice(0, MAX_LINKS);
      // exec 的联网事件只保证可观察到查询。模型自报的链接、日期、摘要不能证明网页存在或支持结论。
      await Promise.allSettled(urls.map((url) => search.verify(url)));
      await seed;
      signal.throwIfAborted();
      const verified = new Set(search.sources().flatMap((s) => [s.url, s.requestedUrl]).filter(Boolean).map(normalizeUrl));
      if (urls.some((url) => !verified.has(normalizeUrl(url)))) {
        await Promise.allSettled([...turn.queries].slice(0, 2).map((query) => search.search(query)));
      }
      signal.throwIfAborted();
      verdict = parseQuotaVerdict(turn.text, search.sources(), date, watch.maxAgeDays);
    }
  }
  try {
    await waitWithSignal(Promise.all([seed, investigate()]), signal);
  } catch {
    issue = timeout.aborted ? '额度调查超过本轮时限'
      : ownerSignal.aborted ? '本轮额度调查已取消' : '额度调查未取得可核实的完整结果';
  }
  const report = search.report();
  if (issue) {
    const summary = `${redactSecrets(issue)}，无法判断是否有新的额度重置预告。`;
    errors.push(`额度监控：${summary}`);
    verdict = unknownQuotaVerdict(summary);
  }
  return {
    ...report, mode: 'codex-agent', ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
    checkedAt: runtime.desktop.now().toISOString(),
    queries: [...new Set([...turn.queries, ...report.queries])],
    verdict,
  };
}
