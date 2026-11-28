// Repository tool since 28.11.2026 (Qwen2API-skb, item 8): taken from a volatile directory of the
// development machine as it stood that day; sha256 of that file:
// 991b0e8d0652f041ec013d4c644b538ae67db00e62536c2ea5e167032613749c. It runs on the development
// machine: the matches of a regular expression with the context around them, by characters,
// masked. Reads only.
// Changed in the repository after a reading review (Qwen2API-skb): the line is masked before it
// is searched, so a match that cuts an address shows its masked pieces and never the address; an
// address whose local part has one or two characters is masked too; and so is the value of a
// URL's key=, sign=, token= or access_token=.

// node ctx.js <file> <regex source> [before=60] [after=140] [max=12]
// Печать совпадений с контекстом (по символам, не по байтам). Ничего никуда не отправляет; адреса и JWT маскируются.
const fs = require('fs');
const [file, src, B, A, MAX] = process.argv.slice(2);
if (!file || !src) { console.error('usage: node ctx.js <file> <regex> [before] [after] [max]'); process.exit(2); }
const re = new RegExp(src, 'g');
const b = +(B || 60), a = +(A || 140), max = +(MAX || 12);
const text = new TextDecoder('utf-8', { fatal: false }).decode(fs.readFileSync(file)).replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '').replace(/\r\n/g, '\n');
const mask = s => s.replace(/eyJ[A-Za-z0-9_.-]+/g, '<jwt>').replace(/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1***@$2').replace(/([?&](?:key|sign|token|access_token)=)[^&\s"']+/gi, '$1<redacted>');
const lines = text.split('\n').map(mask);
let n = 0;
lines.forEach((l, i) => {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(l)) && n < max) {
    const s = Math.max(0, m.index - b), e = Math.min(l.length, m.index + m[0].length + a);
    console.log((i + 1) + ': ' + l.slice(s, m.index) + '⟦' + m[0] + '⟧' + l.slice(m.index + m[0].length, e));
    n++;
    if (m[0].length === 0) re.lastIndex++;
  }
});
console.log('[' + file + ': ' + n + (n >= max ? '+' : '') + ' matches]');
