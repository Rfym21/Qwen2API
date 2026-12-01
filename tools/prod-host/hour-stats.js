// Repository tool since 28.11.2026 (Qwen2API-skb, item 8): taken from a volatile directory of the
// development machine as it stood that day; sha256 of that file:
// 5a78ee04f25c3068eae28e34039fab4b4ab0ae31c80e262c73098cdf7ca63d90. It runs on the development
// machine: the numbers of a window, from saved logs of both containers. Reads only.
// Changed in the repository after a reading review (Qwen2API-skb): where the raw file of a side is
// not in the directory, its masked copy is read — what fetch-logs.sh keeps.

// Usage: node hour-stats.js <log dir> [since ISO] [until ISO]
// Числа живого часа по сохранённым логам (worker.log, app.log): только строки с отметкой времени в окне.
// Воркер: "2026-11-27T07:08:41.141Z текст"; приложение: "2026-11-27 07:08:48 [INFO] …" (UTC).
const fs = require('fs');
const [dir, SINCE, UNTIL] = process.argv.slice(2);
if (!dir) { console.error('usage: node hour-stats.js <dir> [since] [until]'); process.exit(2); }
const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const since = SINCE ? Date.parse(SINCE) : -Infinity;
const until = UNTIL ? Date.parse(UNTIL) : Infinity;
const p2 = n => String(n).padStart(2, '0');
const hms = d => p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds());
const tOfWorker = l => (/^\d{4}-\d\d-\d\dT/.test(l) ? Date.parse(l.slice(0, 24)) : NaN);
const tOfApp = l => (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /.test(l) ? Date.parse(l.slice(0, 10) + 'T' + l.slice(11, 19) + 'Z') : NaN);
// The raw file of a side, or — where fetch-logs.sh removed it — the masked copy it keeps.
const load = (file, tOf) => fs.readFileSync(dir + '/' + (fs.existsSync(dir + '/' + file) ? file : file.replace(/\.log$/, '.masked.log')), 'utf8').replace(/\r\n/g, '\n').split('\n')
  .map(l => l.replace(ansi, '')).map(l => ({ t: tOf(l), l })).filter(x => Number.isFinite(x.t) && x.t >= since && x.t <= until);
const W = load('worker.log', tOfWorker);
const A = load('app.log', tOfApp);
const count = (arr, re) => arr.filter(x => re.test(x.l)).length;
const times = arr => arr.map(x => hms(new Date(x.t))).join(' ');
const norm = s => s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<account>')
  .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>').replace(/"qwen[^"]*"/g, '"<model>"').replace(/\d+(\.\d+)?/g, 'N');
const tally = (arr, keyOf) => { const c = new Map(); for (const x of arr) { const k = keyOf(x); c.set(k, (c.get(k) || 0) + 1); } return [...c.entries()].sort((a, b) => b[1] - a[1]); };
const show = title => { console.log('\n== ' + title); };
const span = arr => (arr.length ? hms(new Date(arr[0].t)) + ' .. ' + hms(new Date(arr[arr.length - 1].t)) : '-');
const q = (nums, p) => { const a = [...nums].sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : '-'; };

console.log('window: ' + (SINCE || 'start of the logs') + ' .. ' + (UNTIL || 'end of the logs'));
console.log('worker: ' + W.length + ' lines ' + span(W) + ' | app: ' + A.length + ' timestamped lines ' + span(A));

show('WORKER — the page token refresh');
const okR = W.filter(x => /token-refresh ok/.test(x.l));
const failR = W.filter(x => /token-refresh failed/.test(x.l));
const okMs = okR.map(x => +(/token-refresh ok \((\d+) ms/.exec(x.l) || [0, NaN])[1]);
console.log('token-refresh ok: ' + okR.length + ' | ms: median ' + q(okMs, 0.5) + ', max ' + (okMs.length ? Math.max(...okMs) : '-'));
console.log('  minutes left as the worker saw them: ' + JSON.stringify(tally(okR, x => (/(\d+) min left/.exec(x.l) || [0, '?'])[1] + ' min')));
console.log('  times: ' + times(okR));
console.log('token-refresh failed: ' + failR.length);
for (const [k, n] of tally(failR, x => (/\(([^)]*)\)/.exec(x.l.slice(x.l.indexOf('token-refresh failed'))) || [0, '?'])[1].replace(/\d+ ms$/, 'N ms'))) console.log('  ' + n + ' × (' + k + ')');
if (failR.length) console.log('  times: ' + times(failR));
for (const x of okR.concat(failR)) console.log('    ' + x.l.slice(11, 150));
// вызовы по страницам: «(k/M pages)» в строках egress; после каждой строки обновления — ближайший вызов (5 с)
const perPage = new Map();
for (const x of W) {
  const m = /\((\d+)\/(\d+) pages/.exec(x.l);
  if (!m || !/^(egress|egress-stream) /.test(x.l.slice(25))) continue;
  const k = m[1];
  if (!perPage.has(k)) perPage.set(k, { n: 0, first: x.t, last: x.t });
  const p = perPage.get(k); p.n++; p.last = x.t;
}
console.log('lines per page: ' + [...perPage.entries()].map(([k, p]) => `page ${k}: ${p.n} lines, ${hms(new Date(p.first))} .. ${hms(new Date(p.last))}`).join(' | '));
for (const r of okR) {
  let next = 'no call within 5 s';
  for (let i = W.indexOf(r) + 1; i < W.length && W[i].t - r.t <= 5000; i++) {
    if (/^egress \//.test(W[i].l.slice(25))) { next = '+' + (W[i].t - r.t) + ' ms ' + W[i].l.slice(25, 110); break; }
  }
  console.log('  after ' + hms(new Date(r.t)) + ' ' + r.l.slice(25, 90) + ' -> ' + next);
}
const unauth = W.filter(x => /— code unauthorized/.test(x.l));
const kind = x => (/egress (\/\S+)/.exec(x.l) || [0, '?'])[1];
console.log('— code unauthorized: ' + unauth.length + ' ' + JSON.stringify(tally(unauth, kind)));
// what came right before each refusal: the latest refresh line before it (within 10 s)
const cls = new Map();
for (const u of unauth) {
  let prev = 'no refresh line before';
  for (let i = W.indexOf(u) - 1; i >= 0 && u.t - W[i].t <= 10000; i--) {
    if (/token-refresh ok/.test(W[i].l)) { prev = 'AFTER token-refresh ok'; break; }
    if (/token-refresh failed/.test(W[i].l)) { prev = 'after token-refresh failed'; break; }
  }
  cls.set(prev, (cls.get(prev) || 0) + 1);
}
console.log('  what preceded each refusal (10 s): ' + JSON.stringify([...cls.entries()]));
for (const u of unauth) console.log('    ' + hms(new Date(u.t)) + ' ' + u.l.slice(25, 130));
const forced = W.filter(x => /renew ok \(forced\)/.test(x.l));
console.log('renew ok (forced): ' + forced.length + (forced.length ? ' | times: ' + times(forced) : ''));
const renewReq = W.filter(x => /request POST \/renew -> (\d+)/.test(x.l));
console.log('/renew answers: ' + JSON.stringify(tally(renewReq, x => (/request POST \/renew -> (\d+) (\d+)ms/.exec(x.l) || [0, '?', '?'])[1]).map(([k, n]) => n + ' × ' + k)) + '; slowest ' + (renewReq.length ? Math.max(...renewReq.map(x => +(/-> \d+ (\d+)ms/.exec(x.l) || [0, 0])[1])) : '-') + ' ms');

show('WORKER — pages, loads, waits');
const opened = W.filter(x => /resident-open ok/.test(x.l));
console.log('resident-open ok: ' + opened.length + ' | front-end: ' + JSON.stringify(tally(opened, x => (/front-end (\S+)\)/.exec(x.l) || [0, '?'])[1])) + ' | times: ' + times(opened));
console.log('resident-close: ' + JSON.stringify(tally(W.filter(x => /resident-close/.test(x.l)), x => (/resident-close (\S+)/.exec(x.l) || [0, '?'])[1])));
console.log('page-load waited: ' + W.filter(x => /page-load waited/.test(x.l)).length + ' | resident-wait ended: ' + W.filter(x => /resident-wait ended/.test(x.l)).length + ' | still running: ' + W.filter(x => /still running/.test(x.l)).length);
console.log('session acquired: ' + W.filter(x => /session acquired/.test(x.l)).length + ' | silent-renew ok: ' + W.filter(x => /silent-renew ok/.test(x.l)).length + ' | renew no reload: ' + W.filter(x => /renew no reload/.test(x.l)).length);

show('WORKER — calls and streams');
const chats = W.filter(x => /egress \/api\/v2\/chats\/new -> \d+/.test(x.l));
console.log('chats/new: ' + chats.length + ' ' + JSON.stringify(tally(chats, x => (/chats\/new -> (\d+)/.exec(x.l) || [0, '?'])[1])) + '; with a code in the body: ' + count(chats, /— code/) + ' ' + JSON.stringify(tally(chats.filter(x => /— code/.test(x.l)), x => (/— code (\S+)/.exec(x.l) || [0, '?'])[1])));
const sts = W.filter(x => /egress \/api\/v2\/files\/getstsToken -> \d+/.test(x.l));
console.log('getstsToken: ' + sts.length + ' ' + JSON.stringify(tally(sts, x => (/getstsToken -> (\d+)/.exec(x.l) || [0, '?'])[1])) + '; with a code in the body: ' + count(sts, /— code/));
const egr = W.filter(x => /request POST \/egress -> \d+/.test(x.l));
console.log('POST /egress answers: ' + JSON.stringify(tally(egr, x => (/-> (\d+) /.exec(x.l) || [0, '?'])[1])) + '; not 200: ' + JSON.stringify(egr.filter(x => !/-> 200 /.test(x.l)).map(x => [hms(new Date(x.t)), (/-> (\d+) (\d+)ms/.exec(x.l) || [0])[1] + ' ' + (/-> (\d+) (\d+)ms/.exec(x.l) || [0, 0, 0])[2] + ' ms'])));
const heads = W.filter(x => /egress-stream \S+ -> \d+ \(/.test(x.l));
console.log('stream heads: ' + heads.length + ' ' + JSON.stringify(tally(heads, x => (/-> (\d+) \(/.exec(x.l) || [0, '?'])[1])));
const ends = W.filter(x => /egress-stream .* end \(/.test(x.l));
const cancels = W.filter(x => /egress-stream .* cancelled \(/.test(x.l));
const failsS = W.filter(x => /egress-stream .* (egress_failed|page_closed|browser_error|egress_timeout) \(/.test(x.l));
console.log('stream ended: ' + ends.length + ' | cancelled by the client: ' + cancels.length + ' | failed: ' + failsS.length + ' ' + JSON.stringify(tally(failsS, x => (/(egress_failed|page_closed|browser_error|egress_timeout)/.exec(x.l) || [0, '?'])[1])));
console.log('  failed streams (time, kind, ms): ' + JSON.stringify(failsS.map(x => [hms(new Date(x.t)), (/(egress_failed|page_closed|browser_error|egress_timeout)/.exec(x.l) || [0, '?'])[1], +(/ \((\d+) ms\)/.exec(x.l) || [0, 0])[1]])));
const headMs = heads.filter(x => /-> 200 \(/.test(x.l)).map(x => +(/\((\d+) ms/.exec(x.l) || [0, NaN])[1]);
console.log('time to head of the 200s (ms): median ' + q(headMs, 0.5) + ', p90 ' + q(headMs, 0.9) + ', max ' + (headMs.length ? Math.max(...headMs) : '-') + '; over 20 s: ' + headMs.filter(x => x > 20000).length);
const other = W.filter(x => !/request POST|egress |egress-stream |token-refresh|renew ok|resident-|session acquired|silent-renew|page-load|listening/.test(x.l));
console.log('other worker lines: ' + other.length);
for (const [k, n] of tally(other, x => norm(x.l.slice(25)).slice(0, 100)).slice(0, 12)) console.log('  ' + n + ' × ' + k);

show('APP — requests and answers');
const reqs = A.filter(x => /发送聊天请求/.test(x.l));
console.log('requests (发送聊天请求): ' + reqs.length + ' | per 10 min: ' + JSON.stringify(tally(reqs, x => x.l.slice(11, 15) + '0')));
console.log('usage lines (usage source=): ' + count(A, /usage source=/) + ' ' + JSON.stringify(tally(A.filter(x => /usage source=/.test(x.l)), x => (/usage source=(\S+)/.exec(x.l) || [0, '?'])[1])));
console.log('image/video requests (发送图片视频请求): ' + count(A, /发送图片视频请求/) + ' | file uploads done (文件上传到OSS成功): ' + count(A, /文件上传到OSS成功/));
console.log('v2 会话已续期: ' + count(A, /v2 会话已续期/) + ' | v2 会话续期失败: ' + count(A, /v2 会话续期失败/) + ' | v2 会话恢复完成: ' + count(A, /v2 会话恢复完成/));
const retryW = A.filter(x => /\[WARN\].*(?:非流式|流式)整体重试 \(原因:/.test(x.l));
const retryI = A.filter(x => /(?:非流式|流式)整体重试成功/.test(x.l));
// Since Qwen2API-jy9 (2026-11-30): the delivered line of a request switched for the daily-limit notice says how many
// switches it took (src/utils/whole-answer-retry.js). The count is no part of the reason it is tallied by.
const reasonOf = x => (/(?:非流式|流式)整体重试成功 \(原因: ([^)]*)\)/.exec(x.l) || [0, '?'])[1].replace(/, \d+ switch(?:es)?$/, '');
const switches = retryI.map(x => (/整体重试成功 \(原因: daily_limit_notice, (\d+) switch(?:es)?\)/.exec(x.l) || [0, null])[1])
  .filter(x => x !== null).map(Number);
console.log('jk9 retries started: ' + retryW.length + ' ' + JSON.stringify(tally(retryW, x => (/(?:非流式|流式)整体重试 \(原因: ([^)]*)\)/.exec(x.l) || [0, '?'])[1])));
console.log('jk9 retries delivered: ' + retryI.length + ' ' + JSON.stringify(tally(retryI, reasonOf)));
console.log('jy9 notice switches of the delivered: ' + switches.reduce((sum, n) => sum + n, 0) + ' over ' + switches.length + ' request(s) | more than one switch: ' + switches.filter(n => n > 1).length);
// A stream's own words — not the same inside the words of an answer read whole.
console.log('6qx stream retries started: ' + retryW.filter(x => /(?<!非)流式整体重试 \(/.test(x.l)).length + ' | delivered: ' + retryI.filter(x => /(?<!非)流式整体重试成功/.test(x.l)).length);
console.log('  started at: ' + times(retryW) + ' | delivered at: ' + times(retryI));
// Since Qwen2API-mhz (2026-11-30): the daily limit (Qwen2API-0mj). The lines are the counter's
// (tools/egress-log-watch.js): the recognition of the notice — app.dailyLimitNotice; the rotator's two marks —
// app.quotaMarked.model, .account; every account out for the model — app.dailyLimitExhausted; and the three ways
// the request is asked again — the switch inside the Anthropic stream (app.dailyLimitRetry.stream, .stream.delivered),
// the switch inside an agent's turn (app.dailyLimitRetry.agent), and the request's whole retry made for the notice
// (app.wholeAnswerRetry.daily_limit_notice, with its delivery) — since Qwen2API-jy9 one begun line for every switch,
// and a delivered line that says how many there were; before it, one of each. The counter anchors its two marks at
// the start of the message; here the line carries the logger's prefix before it, so they are anchored at its end only.
const noticed = A.filter(x => /\(daily_limit_notice\)：账户/.test(x.l));
const markedModel = A.filter(x => /账户 \S+ 模型 \S+ 额度已耗尽，该模型暂停轮询 \d+ 分钟$/.test(x.l));
const markedAccount = A.filter(x => /账户 \S+ 额度已耗尽，暂停轮询 \d+ 分钟$/.test(x.l));
const allOut = A.filter(x => / 的额度在所有可用账户上已用尽，最早 /.test(x.l));
const limitStream = A.filter(x => x.l.includes('Anthropic 流式日限额静默重试 (daily_limit_retry)'));
const limitStreamOk = A.filter(x => x.l.includes('Anthropic 流式日限额静默重试成功 (daily_limit_retry_ok)'));
const limitAgent = A.filter(x => /\(daily_limit_retry\); retrying with a different healthy account$/.test(x.l));
const limitWhole = retryW.filter(x => /整体重试 \(原因: daily_limit_notice\)$/.test(x.l));
const limitWholeOk = retryI.filter(x => /整体重试成功 \(原因: daily_limit_notice(?:, \d+ switch(?:es)?)?\)$/.test(x.l));
console.log('daily limit: noticed ' + noticed.length + ' | every account out for the model: ' + allOut.length + ' | marked: a model ' + markedModel.length + ', an account ' + markedAccount.length +
  ' | asked again: in the Anthropic stream ' + limitStream.length + ' (delivered ' + limitStreamOk.length + '), in an agent\'s turn ' + limitAgent.length + ', the request\'s whole retry: begun ' + limitWhole.length + ' (a switch each), delivered ' + limitWholeOk.length + ')');
console.log('  noticed at: ' + times(noticed) + ' | every account out at: ' + times(allOut) + ' | a model marked at: ' + times(markedModel) + ' | an account marked at: ' + times(markedAccount));
// Since Qwen2API-27f (2026-12-01): a session qwen.ai refuses whatever sign-ins get. The lines are the counter's
// (tools/egress-log-watch.js): the rotator's mark — app.sessionRefused.cooldowns, once per account put out of rotation
// for half an hour after two sign-ins in a row whose session was refused —; and the request's whole retry made for
// the refusal — app.wholeAnswerRetry.session_refused, one begun line for every switch to another account —, with the
// delivered line that says how many there were (app.sessionRefusedRetry.*). Anchored as the daily limit's are.
const refusedSessionMarked = A.filter(x => /账户 \S+ 会话连续 \d+ 次在完整登录后被拒 \(session_refused\)，暂停轮询 \d+ 分钟，至 \d\d:\d\d UTC$/.test(x.l));
const refusedSessionWhole = retryW.filter(x => /整体重试 \(原因: session_refused\)$/.test(x.l));
const refusedSessionWholeOk = retryI.filter(x => /整体重试成功 \(原因: session_refused(?:, \d+ switch(?:es?)?)?\)$/.test(x.l));
console.log('refused session: accounts put out of rotation ' + refusedSessionMarked.length + ' | asked again on another account: begun ' + refusedSessionWhole.length + ' (a switch each), delivered ' + refusedSessionWholeOk.length + ')');
console.log('  put out at: ' + times(refusedSessionMarked));
// Since Qwen2API-zps (2026-12-01), the lines are the counter's (tools/egress-log-watch.js): the chats/new road the
// whole retry can take — the worker's refusal of the call by the one code a chats_new_timeout retry follows, and
// the request asked again for it —; the switch that had nowhere to start, its three lines in one run —; and the
// retry the request had but was not made, its client gone while the attempt was out (PR #91). Anchored at the end,
// as the refused session's are: the app's line carries the logger's prefix before the message.
const chatsNewWorker = A.filter(x => /chats\/new через signin-worker не прошёл \(egress_timeout\)/.test(x.l));
const chatsNewRetry = retryW.filter(x => /整体重试 \(原因: chats_new_timeout\)$/.test(x.l));
const chatsNewRetryOk = retryI.filter(x => /整体重试成功 \(原因: chats_new_timeout\)$/.test(x.l));
console.log('chats/new road: the worker could not carry ' + chatsNewWorker.length + ' | asked again for it: begun ' + chatsNewRetry.length + ', delivered ' + chatsNewRetryOk.length);
const nowhereExcluded = A.filter(x => /没有未排除且可用的账户，停止重试$/.test(x.l));
const nowhereTokens = A.filter(x => /所有账户令牌都不可用$/.test(x.l));
const nowhereToken = A.filter(x => /无法获取有效的访问令牌$/.test(x.l));
console.log('switch nowhere (a pass-over emptied the pool): excluded ' + nowhereExcluded.length + ' | no tokens ' + nowhereTokens.length + ' | no token to send on ' + nowhereToken.length);
const clientLeft = A.filter(x => /整体重试不需要 \(原因: client_left\)$/.test(x.l));
console.log('retries not made, the client gone while the attempt was out (client_left): ' + clientLeft.length);
const errs = A.filter(x => /\[ERROR\]/.test(x.l));
const warns = A.filter(x => /\[WARN\]/.test(x.l));
console.log('ERROR lines: ' + errs.length + ' | WARN lines: ' + warns.length);
console.log('ERROR by shape:');
for (const [k, n] of tally(errs, x => norm(x.l.slice(21)).slice(0, 110))) console.log('  ' + n + ' × ' + k);
console.log('WARN by shape:');
for (const [k, n] of tally(warns, x => norm(x.l.slice(21)).slice(0, 110)).slice(0, 14)) console.log('  ' + n + ' × ' + k);
const failed = A.filter(x => /Qwen chat creation failed: category=(\S+), status=(\d+)/.test(x.l));
console.log('chat creation failed: ' + failed.length + ' ' + JSON.stringify(tally(failed, x => (/category=(\S+), status=(\d+)/.exec(x.l) || [0, '?'])[0])));
console.log('  chat failed lines (聊天处理错误): ' + count(A, /❌ 聊天处理错误/) + ' | non-stream failed (非流式聊天处理错误): ' + count(A, /❌ 非流式聊天处理错误/) + ' | request failed (发送聊天请求失败): ' + count(A, /❌ 发送聊天请求失败/));
console.log('  transport retried (聊天请求传输错误): ' + count(A, /聊天请求传输错误/) + ' | transport failed (聊天请求传输失败): ' + count(A, /❌ 聊天请求传输失败/));
console.log('  model map WARN: ' + count(warns, /has no MODEL_MAP entry/) + ' | STS retries (等待Nms后重试): ' + count(warns, /后重试/) + ' | cooldown WARN: ' + count(warns, /冷却期/));
