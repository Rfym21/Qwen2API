// Repository tool since 28.11.2026 (Qwen2API-skb, item 8): taken from a volatile directory of the
// development machine as it stood that day; sha256 of that file:
// 87e3e527a9c1b3ba85926e84725324468cc455deec5b4c33cd291c92b467aec5. It runs on the development
// machine: prints a file masked — soft UTF-8, terminal colors off, JWTs and account addresses
// masked. Reads only.
// Changed in the repository after a reading review (Qwen2API-skb): an address whose local part has
// one or two characters is masked too (it was printed whole), and so is the value of a URL's
// key=, sign=, token= or access_token=.

// Печать файла с маскировкой: node print.js <file> [first line] [last line]
// Байты декодируются как UTF-8 без строгого режима (обрезанный многобайтый знак не превращает весь вывод в кракозябры),
// ANSI-цвета убираются, JWT, адреса аккаунтов и ключи в ссылках маскируются. Ничего никуда не отправляет.
const fs = require('fs')
const [file, from, to] = process.argv.slice(2)
if (!file) { console.error('usage: node print.js <file> [first line] [last line]'); process.exit(2) }
const buf = fs.readFileSync(file)
let text = new TextDecoder('utf-8', { fatal: false }).decode(buf).replace(/\r\n/g, '\n')
text = text
  .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '')
  .replace(/eyJ[A-Za-z0-9_.-]+/g, '<jwt>')
  .replace(/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1***@$2')
  .replace(/(:\/\/[^:/@ ]+:)[^@ ]+@/g, '$1<redacted>@')
  .replace(/([?&](?:key|sign|token|access_token)=)[^&\s"']+/gi, '$1<redacted>')
const lines = text.split('\n')
const a = from ? Math.max(1, Number(from)) : 1
const b = to ? Math.min(lines.length, Number(to)) : lines.length
console.log(lines.slice(a - 1, b).join('\n'))
if (a > 1 || b < lines.length) console.log(`[${file}: lines ${a}-${b} of ${lines.length}]`)
