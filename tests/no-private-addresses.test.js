const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

// The repository is public (Qwen2API-18r): an address of a private range in it tells a reader more of the owner's
// network than an example needs. Since Qwen2API-skb (2026-11-28) none is added: this file fails on one in a tracked
// file — upstream's own lines excepted. What work needs is given another way (the runbook, «Скрипты хоста в
// репозитории»; CLAUDE.md): a placeholder by its role in the documents, the environment in scripts.
// Since Qwen2API-9gu, item 2 (2026-11-28), tests/ is read as well: an address of a private range there is one of the
// few examples, named in TEST_EXAMPLES, or it is not — and fails as it would anywhere else. The forms of address the
// rule does not read — IPv6 unique-local and link-local, 169.254/16, 100.64/10, in-addr.arpa, the dashed notation —
// stay unread on purpose: the owner's own records hold addresses of the three ranges only (looked through that day,
// by counts), so a rule for the rest would say of nothing that is there.

const root = path.join(__dirname, '..')
// 10/8, 172.16/12 and 192.168/16 — an address on its own: no longer number and no version on either side of it
// (the version of package.json has a piece that reads as an address).
const PRIVATE = /(?<![0-9.])((?:10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3}|172\.(?:1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}))(?![0-9]|\.[0-9])/g

// Upstream's own lines (Rfym21/Qwen2API, main 1b38a50): its proxy examples, on the same line numbers as upstream has
// them — in the three READMEs and in .env.example. Kept as upstream has them, for the fork stays close to upstream
// (CLAUDE.md), and an example of 10.0.0.1 in upstream's public README is no address of the owner's. A line reworded
// here is no longer upstream's: the address on it is the fork's own, and this guard says so.
const UPSTREAM_LINES = {
    'README.md': [
        'ACCOUNTS=user1@mail.com:pass1|http://10.0.0.1:8080,user2@mail.com:pass2|socks5://10.0.0.2:1080',
        '      "proxy": "http://10.0.0.1:8080"'
    ],
    'README-en.md': [
        'ACCOUNTS=user1@mail.com:pass1|http://10.0.0.1:8080,user2@mail.com:pass2|socks5://10.0.0.2:1080',
        '      "proxy": "http://10.0.0.1:8080"'
    ],
    'README-ru.md': [
        'ACCOUNTS=user1@mail.com:pass1|http://10.0.0.1:8080,user2@mail.com:pass2|socks5://10.0.0.2:1080',
        '      "proxy": "http://10.0.0.1:8080"'
    ],
    '.env.example': [
        '#   ACCOUNTS=user1@mail.com:pass1|http://10.0.0.1:8080,user2@mail.com:pass2|socks5://10.0.0.2:1080'
    ]
}

// The addresses of private ranges that the tests stand as examples — none of them the owner's (looked up that day).
// A test that needs another one names it here, where the choice is seen.
const TEST_EXAMPLES = new Set([
    '10.0.0.1', '10.0.0.2', '10.1.2.3', '10.1.2.4', '10.1.2.5', '10.1.2.6', '10.2.3.4', '10.5.6.7', '10.9.9.9',
    '172.16.0.1', '172.16.0.2', '172.31.255.254', '192.168.1.4'
])

/** The addresses of private ranges in a text, each with the line it is on, from 1. */
function privateAddresses(text) {
    const found = []
    text.split(/\r?\n/).forEach((line, i) => {
        PRIVATE.lastIndex = 0
        let hit
        while ((hit = PRIVATE.exec(line))) found.push({ line: i + 1, address: hit[1] })
    })
    return found
}

/** Whether the line is one of upstream's own, in that file. */
const allowed = (file, line) => Boolean((UPSTREAM_LINES[file] || []).includes(line.trimEnd()))

/** `file:line` of every line with an address that is not on upstream's line in its file — in tests/ only when the line has one that is not a named example. */
function offendersIn(files, textOf) {
    const offenders = []
    for (const file of files) {
        const text = textOf(file)
        if (text === undefined) continue
        const lines = text.split(/\r?\n/)
        // A line is said once, be there one address on it or two.
        const byLine = new Map()
        for (const { line, address } of privateAddresses(text)) {
            if (!byLine.has(line)) byLine.set(line, [])
            byLine.get(line).push(address)
        }
        for (const [line, addresses] of byLine) {
            if (allowed(file, lines[line - 1])) continue
            if (file.startsWith('tests/') && addresses.every(address => TEST_EXAMPLES.has(address))) continue
            offenders.push(`${file}:${line}`)
        }
    }
    return offenders
}

/**
 * The rules of a .gitignore as far as this guard needs them: what it keeps out of the repository. A name — of a
 * directory or of a file — at any depth, unless a leading slash anchors it to the root; `*.ext`. A rule with another
 * wildcard ignores nothing here.
 */
function ignoredBy(gitignore) {
    const rules = []
    for (const raw of gitignore.split(/\r?\n/)) {
        const line = raw.trim()
        if (!line || line.startsWith('#') || line.startsWith('!') || /[[?*]/.test(line.replace(/^\*(\.\w+)$/, ''))) continue
        rules.push({ anchored: line.startsWith('/'), name: line.replace(/^\//, '').replace(/\/$/, '') })
    }
    return relative => rules.some(({ anchored, name }) => {
        const extension = /^\*(\.\w+)$/.exec(name)
        if (extension) return relative.endsWith(extension[1])
        return anchored ? relative === name || relative.startsWith(`${name}/`) : relative === name || relative.split('/').includes(name)
    })
}

/** Every file under a directory, by path from it, but for .git and what its .gitignore keeps out. */
function walkedIn(dir) {
    const ignored = ignoredBy(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'))
    const walked = []
    const visit = (at, relative) => {
        for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
            if (entry.name === '.git') continue
            const here = relative ? `${relative}/${entry.name}` : entry.name
            if (ignored(here)) continue
            if (entry.isDirectory()) visit(path.join(at, entry.name), here)
            else if (entry.isFile()) walked.push(here)
        }
    }
    visit(dir, '')
    return walked.sort()
}

/** What Git tracks, tests/ among them; where Git cannot answer — a copy of the tree, as the gate's container has —, what the disk holds outside .git and .gitignore. */
function filesToRead() {
    try {
        return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] })
            .split('\0').filter(file => file)
    } catch {
        return walkedIn(root)
    }
}

const read = file => {
    try { return fs.readFileSync(path.join(root, file), 'utf8') } catch { return undefined }
}

test('what counts as a private address, and what does not', () => {
    const found = text => privateAddresses(text).map(hit => hit.address)
    // An address on its own, wherever it stands.
    assert.deepEqual(found('ssh root@10.1.2.3'), ['10.1.2.3'])
    assert.deepEqual(found('nameserver 10.1.2.3.'), ['10.1.2.3'])
    assert.deepEqual(found('http://192.168.1.4:8080 and socks5://172.16.0.2:1080'), ['192.168.1.4', '172.16.0.2'])
    assert.deepEqual(found('--dns 10.1.2.3 --user 1000:1000'), ['10.1.2.3'])
    assert.deepEqual(found('@10.1.2.3 (10.1.2.4) [10.1.2.5] 10.1.2.6/24'), ['10.1.2.3', '10.1.2.4', '10.1.2.5', '10.1.2.6'])
    assert.deepEqual(found('line one\n10.5.6.7\nline three'), ['10.5.6.7'])
    // The ends of the ranges: 172.15 and 172.32 are not private.
    assert.deepEqual(found('172.15.0.1 172.16.0.1 172.31.255.254 172.32.0.1'), ['172.16.0.1', '172.31.255.254'])
    // Not an address: a version that has a piece reading as one, a number with a fourth group longer or a fifth one,
    // another network's addresses, loopback, the documentation blocks of RFC 5737.
    assert.deepEqual(found('"version": "26.10.19.00.34", badge 26.10.19.00.34-blue'), [])
    assert.deepEqual(found('10.1.2.3000 and 1.10.1.2.3.4 and 110.1.2.3'), [])
    assert.deepEqual(found('8.209.5.182, 170.33.12.244, 1.1.1.1, 127.0.0.11, 0.0.0.0, 192.0.2.53, 203.0.113.0/24'), [])
})

test('the guard reads a set of files as it should — upstream’s line in its file passes, the same line elsewhere and any other line do not; in tests/ a named example passes and another address does not', () => {
    const upstream = UPSTREAM_LINES['README.md'][0]
    // The line as it is, with what a line ending may leave after it; a line is compared whole — its indentation is upstream's too.
    assert.ok(allowed('README.md', `${upstream}  `))
    assert.ok(!allowed('README.md', `  ${upstream}`), 'indented otherwise: not the same line')
    assert.ok(!allowed('docs/proxy.md', upstream), 'the same line in a file of the fork')
    assert.ok(!allowed('README.md', upstream.replace('8080', '9999')), 'the line reworded')
    const files = ['README.md', 'README-en.md', 'docs/a.md', 'src/b.js', 'tests/t.js', 'tests/u.js', 'tests/v.js', 'tests/w.js', '.env.example', 'CLAUDE.md', 'gone.md']
    // In tests/: a named example is nothing to say, another address is; on a line with one of each, the line is said.
    // An address that is not a named example cannot be written here as itself — the guard reads this file too —,
    // so it is put together when the test runs.
    const stranger = ['10', '4', '5', '6'].join('.')
    const other = ['10', '7', '7', '7'].join('.')
    const texts = {
        'README.md': `# Qwen2API\n${upstream}\n`,
        'README-en.md': `${UPSTREAM_LINES['README-en.md'][1]}\nsocks5://10.9.9.9:1080\n`,
        'docs/a.md': 'ssh root@10.1.2.3\n',
        'src/b.js': 'const PROXY = \'http://10.0.0.1:8080\'\nconst host = \'8.8.8.8\'\n',
        'tests/t.js': 'const example = \'10.2.3.4\'\n',
        'tests/u.js': `const proxy = 'socks5://${stranger}:1080'\n`,
        'tests/v.js': `from 10.0.0.1 to ${other}\n`,
        'tests/w.js': '10.0.0.1 and 10.0.0.2\n',
        '.env.example': `${UPSTREAM_LINES['.env.example'][0]}\n`
    }
    // The same numbers outside tests/ are said there, whatever the examples: 10.9.9.9, 10.1.2.3 and 10.0.0.1 are named above.
    assert.deepEqual(offendersIn(files, file => texts[file]), ['README-en.md:2', 'docs/a.md:1', 'src/b.js:1', 'tests/u.js:1', 'tests/v.js:1'])
})

test('without Git the guard walks the disk and leaves out what .gitignore keeps out of the repository', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-guard-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const put = file => {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
        fs.writeFileSync(path.join(dir, file), 'x\n')
    }
    for (const file of ['README.md', 'docs/a.md', 'src/public/dist/a.js', 'sub/only-root/a.js', 'node_modules/x/index.js',
        '.beads/issues.jsonl', 'docs_fork/notes.md', '.env', 'data/data.json', 'logs/app.log', 'deep/logs/app.log',
        'public/dist/assets/a.js', 'only-root/a.js', 'sub/anywhere/a.js', 'signin-worker/profiles/account-1/x', 'tests/x.test.js']) put(file)
    // The repository's rules, and two of the test's own: one anchored to the root, one not.
    fs.writeFileSync(path.join(dir, '.gitignore'), `${fs.readFileSync(path.join(root, '.gitignore'))}\n/only-root\nanywhere/\n`)
    // A copy of a worktree carries a .git that points elsewhere: a file, not a repository.
    fs.writeFileSync(path.join(dir, '.git'), 'gitdir: nowhere\n')
    // The walk of that copy, as filesToRead falls back to: .gitignore itself is a file of the repository; what it keeps out is not read, and what it anchors to the root counts only there. tests/ is walked like the rest.
    assert.deepEqual(walkedIn(dir), ['.gitignore', 'README.md', 'docs/a.md', 'src/public/dist/a.js', 'sub/only-root/a.js', 'tests/x.test.js'])
})

test('no address of a private range in a tracked file — upstream’s own lines and the tests’ named examples excepted', () => {
    const files = filesToRead()
    // The guard reads what is there: a list with the repository's own files in it, not none.
    assert.ok(files.includes('README.md') && files.includes('CLAUDE.md') && files.includes('package.json'), `${files.length} files`)
    assert.ok(files.includes('tests/no-private-addresses.test.js'), 'tests are read')
    assert.deepEqual(offendersIn(files, read), [])
})
