// Repository tool since 28.11.2026 (Qwen2API-skb, item 8): taken from a volatile directory of the
// development machine as it stood that day; sha256 of that file:
// 14e7d8297314186aaf04d6520881765a97371ef0a44eff97925688435606d2c1. It runs on the development
// machine: numbers of a window from saved logs — the worker's 504s and 5xx heads, the reloads, the
// app's token timer. Reads only.
// Changed in the repository after a reading review (Qwen2API-skb): without a directory it says its
// usage; where the raw file of a side is not in the directory, its masked copy is read — what
// fetch-logs.sh keeps.

// node count.js <log dir> [since ISO] [until ISO]
// Числа волны 6 по сохранённым логам (worker.log, app.log): 5ne, p4m, 2ba, tzt, 90z. Адреса в печать не попадают.
const fs = require('fs');
const [dir, SINCE, UNTIL] = process.argv.slice(2);
if (!dir) { console.error('usage: node count.js <log dir> [since ISO] [until ISO]'); process.exit(2); }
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
const mask = s => s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<account>').replace(/eyJ[A-Za-z0-9_.-]+/g, '<jwt>');
const tally = (arr, keyOf) => { const c = new Map(); for (const x of arr) { const k = keyOf(x); c.set(k, (c.get(k) || 0) + 1); } return JSON.stringify([...c.entries()].sort((a, b) => b[1] - a[1])); };
const at = x => hms(new Date(x.t));
console.log('window: ' + (SINCE || 'start of the logs') + ' .. ' + (UNTIL || 'end of the logs') + ' | worker lines ' + W.length + ' | app lines ' + A.length);

console.log('\n== 5ne — reloads that did not finish in 30 s');
console.log('/renew -> 500: ' + count(W, /request POST \/renew -> 500/) + ' | resident-close operation_failed: ' + count(W, /resident-close operation_failed/));
console.log('/renew answers: ' + tally(W.filter(x => /request POST \/renew ->/.test(x.l)), x => (/request POST \/renew -> (\d+) (\d+)ms/.exec(x.l) || [0, '?'])[1]));

console.log('\n== p4m — forced reloads');
const forced = W.filter(x => /renew ok \(forced\)/.test(x.l));
console.log('worker renew ok (forced): ' + forced.length + (forced.length ? ' | times: ' + times(forced) : ''));
const renewed = A.filter(x => /v2 会话已续期/.test(x.l));
console.log('app v2 会话已续期: ' + renewed.length + ' by reason: ' + tally(renewed, x => (/触发原因: ([^)]*)/.exec(x.l) || [0, '?'])[1]) + (renewed.length ? ' | times: ' + times(renewed) : ''));
console.log('worker — code unauthorized: ' + count(W, /— code unauthorized/));

console.log('\n== 2ba — the worker\'s own 504 and heads 5xx from qwen.ai');
const e504 = W.filter(x => /request POST \/egress -> 504 (\d+)ms/.test(x.l));
const cls = x => { const ms = +(/-> 504 (\d+)ms/.exec(x.l))[1]; return ms < 300000 ? 'noAnswer (<5 min)' : ms < 600000 ? 'generation (5-10 min)' : 'noHead (>=10 min)'; };
console.log('POST /egress -> 504: ' + e504.length + ' ' + tally(e504, cls) + (e504.length ? ' | (time, ms): ' + JSON.stringify(e504.map(x => [at(x), +(/-> 504 (\d+)ms/.exec(x.l))[1]])) : ''));
console.log('POST /egress -> not 2xx: ' + tally(W.filter(x => /request POST \/egress -> [^2]/.test(x.l)), x => (/-> (\d+) (\d+)ms/.exec(x.l) || [0, '?'])[0]));
const h50 = W.filter(x => /egress-stream \S+ -> 5\d\d \(/.test(x.l));
console.log('egress-stream heads 5xx: ' + h50.length + ' ' + tally(h50, x => (/-> (\d+) \(/.exec(x.l) || [0, '?'])[1]) + (h50.length ? ' | (time, status, ms): ' + JSON.stringify(h50.map(x => [at(x), (/-> (\d+) \(/.exec(x.l) || [0, '?'])[1], +(/\((\d+) ms/.exec(x.l) || [0, 0])[1]])) : ''));
console.log('egress-stream heads all: ' + tally(W.filter(x => /egress-stream \S+ -> \d+ \(/.test(x.l)), x => (/-> (\d+) \(/.exec(x.l) || [0, '?'])[1]));

console.log('\n== tzt — a code on the end line of a stream');
console.log('egress-stream end lines with "— code": ' + count(W, /egress-stream .* end \([^)]*\) — code /) + ' | any egress-stream line with "— code": ' + count(W, /egress-stream .*— code/));
console.log('egress-stream lines by ending: ' + tally(W.filter(x => /egress-stream .* \(/.test(x.l)), x => (/egress-stream [^(]*?(\w+) \(/.exec(x.l) || [0, '?'])[1]));

console.log('\n== 90z — the token timer of the app');
console.log('开始自动刷新令牌: ' + count(A, /开始自动刷新令牌/) + ' | 没有需要刷新的令牌: ' + count(A, /没有需要刷新的令牌/) + ' | 发现 N 个令牌需要刷新: ' + count(A, /发现 \d+ 个令牌需要刷新/) + ' | 令牌刷新并保存成功: ' + count(A, /令牌刷新并保存成功/));
for (const x of A.filter(x => /发现 \d+ 个令牌需要刷新/.test(x.l))) console.log('  ' + at(x) + ' ' + mask(x.l).slice(20, 170));
console.log('worker renew ok (forced): ' + count(W, /renew ok \(forced\)/) + ' | renew ok (N sessions): ' + count(W, /renew ok \(\d+ sessions?\)/) + ' | renew no reload: ' + count(W, /renew no reload/));
const plain = W.filter(x => /renew ok \(\d+ sessions?\)/.test(x.l));
if (plain.length) console.log('  renew ok without (forced), times: ' + times(plain));
