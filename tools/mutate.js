'use strict'

/*
 * The mutation run with a control (Qwen2API-mhz).
 *
 * Repository tool since 30.11.2026: one scenario instead of three volatile ones, each session
 * writing its own. Taken from volatile directories of the development machine as they stood that
 * day; sha256 of those files:
 *   C:\temp\qwen-0mj-tools\mutate.js
 *     74e220d2d413a283adcf3e24520900a5efe7d6151f212f90babea5fad7ba2ff6
 *     the run by a spec: the control by test groups, the ceiling on a file, --only, --out
 *   C:\temp\ux4\q\mutate-6qx.js
 *     51be219e227c93d227ebf0b50ea05a95269c14da0fe5f96c77fa706891a44582
 *   C:\temp\ux4\q\mutate-host.js
 *     6367bf34cb1a4cc8496921dcc2e0fd0bf503030749b500484f2416344310a43e
 *     the list built into the script, one file of tests; a test as a pair [file, test name
 *     pattern]; --only by a prefix
 *   C:\temp\qwen-0mj-tools\check-spec.js
 *     e99c74d35daf474dab55a25797487260fac541691819a4bb0b7f9a432f453976
 *     the anchors alone — here the mode --check
 * This copy differs from the originals by these comment lines; by the pairs and --only by a unique
 * prefix, taken from the 6qx script; by the journal of a hard stop and --restore; and by what is
 * told apart — a hang, a run that ended before it reported, a run in which no test passed, a
 * mutant that breaks the syntax, a file that did not take its original back — each said so, with
 * its own exit code. What one reading review found on 30.11.2026 is told of in the commit.
 *
 * What it does. Each mutant of a spec is applied to a file of the tree in its turn, the tests
 * named for it are run, and the file is put back and read back. Before the first mutant the same
 * tests are run on the tree as it is — the control: a mutant "caught" by a test that is red on its
 * own proves nothing (on 28.11.2026 four times it was the test that was red, not the code), so a
 * control that is not green stops the run, and nothing is judged. A mutant that no test turns red
 * is ESCAPED: a layer without a distinguishing test — write the test, or remove the dead branch.
 *
 * usage: node tools/mutate.js <tree> <spec module> [--only ID,ID] [--check] [--out file] [--restore]
 *        node tools/mutate.js --restore
 *
 * A spec is a CommonJS module: a list of { id, file, find, replace, tests }. `file` is from the
 * root of the tree; `find` is a string that occurs in the file exactly once — zero times, or more
 * than once, and the mutant is ESCAPED with the count said, its tests not run; `tests` is a list
 * of test files or of pairs [file, test name pattern] (--test-name-pattern). The specs of a task
 * live outside the repository, as they do now. Run it on a copy of the tree: a hard stop can leave
 * a mutant in the file (below). The runs need Node 22 or later, as the gate does
 * (--test-isolation), and take the node that runs this script.
 *
 * --only takes ids as they are, or a prefix that fits one mutant. --check only looks for the
 * anchors: nothing is touched, nothing is run; it ends with 1 when one is not found exactly
 * once. --out gets the lines of the run.
 *
 * A mutant is caught when at least one of its runs is red, did not end within the ceiling on a
 * file — 240 s, MUTATE_RUN_TIMEOUT_MS to change it; a hang is caught, and marked so — or ended
 * with 0 before reporting anything (SILENT: a test, or the code under it, left the process). The
 * ceiling ends the test process alone: what it started — a server, git — may live on, as it may
 * with the gate. A run that ended with 0 and no test passed (a pattern that fits no test, a test
 * that skips itself) catches nothing: the mutant is ESCAPED, and that is said; in the control
 * such a run stops everything, as a red or a hanging one does. A mutant that breaks the syntax of
 * its file (.js, .cjs, .mjs) is BROKEN — node --check is run on it before its tests: the loading
 * of the test would catch it, and nothing else. Its tests are not run, it is judged neither way,
 * and the run ends with 3: a fault of the spec. A file that node cannot parse as it is would make
 * every mutant of it BROKEN; it is looked at once, in the control, and its mutants are BROKEN by
 * that, and said so. (The broken mutant was met on 2026-11-30, in the runner's own check by
 * mutation: a mutant of the spec left half a line behind, and was "caught" by it.)
 *
 * Since Qwen2API-a85 (2026-12-01): a pid the system has since given to another process is no
 * longer read as the run that wrote the record — the record says when its run wrote it, and a
 * live pid whose process began after that is restored over, said in the output.
 *
 * The runs get the environment of CI's regression job — the variables the gate is given, AGENTS.md
 * "The test gate". On the host's Node 25 tests/signin-errors.test.js fails on its way out with a
 * libuv assert: a red control on it does not mean the test is red — such a file is run in the
 * container qwen2api-gate-node24.
 *
 * The journal. Before a mutant is applied, the original of its file is put away in
 * <the system's temporary directory>/qwen2api-mutate/ — a directory per file, named by the first
 * sixteen signs of sha256 of the file's real path (of its path as named, once the file is gone),
 * holding `original`, `mutant` and `meta.json` — and the record goes once the file is back. A run
 * that finds a record stops with the file it names (exit 4): the tree may still hold the mutant.
 * --restore puts the originals back first — not while the run that wrote a record is still going
 * (its pid is looked at, and since Qwen2API-a85 its beginning too: a pid the system has given to
 * another process is not the run, the record is restored over it): that is refused with the same
 * code — where the file still holds the mutant, or anything else (that is kept in the record as
 * `found`), and then does what the other arguments say. The journal of a container dies with the
 * container: after a hard stop there, compare the copy with the original (diff -rq) before
 * trusting a run.
 *
 * Exit codes: 0 — every mutant caught; 1 — some escaped; 2 — the control is not green; 3 — the
 * arguments are at fault, or the spec is (a BROKEN mutant included), or the journal cannot be
 * written, or the runner itself failed; 4 — a file is not restored.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')

// The exit codes.
const OK = 0
const ESCAPED = 1
const RED_CONTROL = 2
const ARGS = 3
const NOT_RESTORED = 4

// The ceiling on one test file: a run that does not end within it is a hang.
const RUN_TIMEOUT_MS = 240000

// The environment of CI's regression job — the variables the gate is given (AGENTS.md, "The test
// gate") — over whatever the machine has: a test under a mutant sees what CI's see.
const CI_ENV = {
    API_KEY: 'ci-test-key', DATA_SAVE_MODE: 'none', ACCOUNTS: '', ENABLE_CLI: 'false',
    ENABLE_FILE_LOG: 'false', CACHE_MODE: 'default', SEARCH_INFO_MODE: 'text'
}

const JOURNAL = 'qwen2api-mutate'

const USAGE = [
    'usage: node tools/mutate.js <tree> <spec module> [--only ID,ID] [--check] [--out file] [--restore]',
    '       node tools/mutate.js --restore'
].join('\n')

// The command line in three: the flags, what stands without one, and what is wrong with it.
function parseArgs(argv) {
    const options = { only: [], check: false, restore: false, out: null }
    const positional = []
    for (let at = 0; at < argv.length; at += 1) {
        const arg = argv[at]
        if (arg === '--check') options.check = true
        else if (arg === '--restore') options.restore = true
        else if (arg.startsWith('--')) {
            const named = /^--(only|out)(?:=(.*))?$/.exec(arg)
            if (!named) return { options, positional, error: `unknown option ${arg}` }
            const value = named[2] === undefined ? argv[++at] : named[2]
            if (value === undefined) return { options, positional, error: `${arg}: a value is wanted` }
            if (named[1] === 'out') options.out = value
            else options.only.push(...value.split(',').map(id => id.trim()).filter(id => id !== ''))
        } else positional.push(arg)
    }
    const onlyAsked = argv.some(arg => arg === '--only' || arg.startsWith('--only='))
    if (onlyAsked && options.only.length === 0) return { options, positional, error: '--only: an id is wanted' }
    if (options.check && options.restore) return { options, positional, error: '--check and --restore do not go together' }
    return { options, positional, error: null }
}

// A test of a spec: a file, or a pair [file, test name pattern].
const entryOf = entry => {
    const [file, asked] = Array.isArray(entry) ? entry : [entry, undefined]
    return { file, pattern: asked === undefined || asked === null ? null : asked }
}

// What is wrong with the spec — a list of mutants — for the tree; null when it is sound.
function specError(spec, tree) {
    if (!Array.isArray(spec) || spec.length === 0) return 'a non-empty list of mutants is wanted'
    // Since Qwen2API-mhz (2026-11-30): compared without case on Windows, where a path has no case.
    const root = path.resolve(tree) + path.sep
    const sameCase = text => (process.platform === 'win32' ? text.toLowerCase() : text)
    const ids = new Set()
    for (const [at, mutant] of spec.entries()) {
        const named = `mutant ${at + 1}${mutant && typeof mutant.id === 'string' ? ` (${mutant.id})` : ''}`
        if (!mutant || typeof mutant !== 'object') return `${named} is not an object`
        const { id, file, find, replace, tests } = mutant
        if (typeof id !== 'string' || id.trim() === '') return `${named}: id must be a non-empty string`
        if (ids.has(id)) return `${named}: the id is given twice`
        ids.add(id)
        if (typeof file !== 'string' || file === '') return `${named}: file must be a non-empty string`
        // The tool writes into the file: only inside the tree.
        if (!sameCase(path.resolve(tree, file)).startsWith(sameCase(root))) return `${named}: file "${file}" is not inside the tree`
        if (typeof find !== 'string' || find === '') return `${named}: find must be a non-empty string`
        if (typeof replace !== 'string') return `${named}: replace must be a string`
        if (!Array.isArray(tests) || tests.length === 0) return `${named}: tests must be a non-empty list`
        for (const entry of tests) {
            const { file: testFile, pattern } = entryOf(entry)
            // Since Qwen2API-mhz (2026-11-30): an empty pattern is refused — read as "no pattern", it
            // would have run the whole file.
            if (typeof testFile !== 'string' || testFile === '' ||
                (pattern !== null && (typeof pattern !== 'string' || pattern === ''))) {
                return `${named}: a test is a file or a pair [file, test name pattern] — ${JSON.stringify(entry)}`
            }
        }
    }
    return null
}

// The mutants --only names: an id as it is, or a prefix that fits one mutant. What fits none, or
// more than one, is an error.
function select(spec, tokens) {
    const chosen = []
    for (const token of tokens) {
        const exact = spec.filter(mutant => mutant.id === token)
        const fits = exact.length > 0 ? exact : spec.filter(mutant => mutant.id.startsWith(token))
        if (fits.length === 0) return { error: `--only ${token}: no mutant has this id or prefix` }
        if (fits.length > 1) return { error: `--only ${token}: the prefix fits ${fits.map(mutant => mutant.id).join(', ')}` }
        if (!chosen.includes(fits[0])) chosen.push(fits[0])
    }
    return { chosen }
}

// How often `find` occurs in the file of the tree; a string when the file cannot be read.
function anchorCount(tree, file, find) {
    let text
    try { text = fs.readFileSync(path.resolve(tree, file), 'utf8') } catch (error) { return `cannot be read (${error.code || error.message})` }
    return text.split(find).length - 1
}

const journalDir = () => path.join(os.tmpdir(), JOURNAL)

// The file as it is reached — its real path while it exists, which makes one of the spellings of
// a Windows path (case, short names, links) — or as it is named once it is gone.
const reached = file => {
    try { return fs.realpathSync.native(file) } catch { return file }
}

// A record is named by the file it is about, however the tree was spelled on the command line.
const recordOf = file => path.join(journalDir(), crypto.createHash('sha256').update(reached(file)).digest('hex').slice(0, 16))

// Whether the run that wrote a record is still going. A pid that is there but may not be asked
// (EPERM) is a live one; one that is no one's is not. A pid given since to another process looks
// alive here: the message of --restore says how that is met.
const alive = pid => {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

// When the process of a pid began, in epoch ms — or null when it cannot be told. Windows says it
// through PowerShell, everything with a /proc — by the process's own start ticks and the time of
// the boot; both readings are coarser than a tick or two, well within what "began before the
// record was written" needs to be told by.
const processStartMs = pid => {
    if (!Number.isInteger(pid) || pid <= 0) return null
    if (process.platform === 'win32') {
        const read = spawnSync('powershell', ['-NoProfile', '-Command',
            `[long](((Get-Process -Id ${pid}).StartTimeUtc.Ticks - 621355968000000000) / 10000)`],
        { encoding: 'utf8', windowsHide: true })
        if (read.status !== 0) return null
        const ms = Number(`${read.stdout || ''}`.trim())
        return Number.isFinite(ms) && ms > 0 ? ms : null
    }
    try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
        // The field of the start (starttime, the 22nd) stands the 20th from the state, which follows
        // the name of the process — a name that may hold spaces and brackets of its own.
        const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).trim().split(' ')[19])
        const boot = /^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'))
        if (!Number.isFinite(ticks) || !boot) return null
        const hz = Number(`${spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout || ''}`.trim()) || 100
        return Number(boot[1]) * 1000 + Math.round(ticks * 1000 / hz)
    } catch { return null }
}

// The run of a record: a live pid, one whose process began before the record was written — the
// record's `started` is what the run itself put down, a moment after it began the mutant. The
// system gives a dead run's pid to another process (Qwen2API-a85, 2026-12-01): a live pid whose
// process began after that writing is another process's, and the record is restored over it. Five
// seconds stand for the coarseness of the two readings and the clocks. Where the start time cannot
// be read — or the record is of an older make and says nothing of the pid — a live pid stays the
// run, refused as before.
const RUN_START_SLACK_MS = 5000
const runAlive = (pid, started) => {
    if (!alive(pid)) return false
    const began = processStartMs(pid)
    const wrote = Date.parse(typeof started === 'string' ? started : '')
    if (began === null || !Number.isFinite(wrote)) return true
    return began <= wrote + RUN_START_SLACK_MS
}

// The records of runs that did not end: each a directory with `original` and `meta.json`. The
// latter is written last — before the tree is touched — and renamed into place: a record without
// it was never whole, and no mutant was written after it.
function readJournal() {
    const dir = journalDir()
    const records = []
    for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        const record = path.join(dir, entry.name)
        const meta = path.join(record, 'meta.json')
        if (!entry.isDirectory() || !fs.existsSync(meta) || !fs.existsSync(path.join(record, 'original'))) continue
        let data
        try { data = JSON.parse(fs.readFileSync(meta, 'utf8')) } catch { continue }
        if (typeof data.file === 'string') records.push({ record, ...data })
    }
    return records.sort((a, b) => a.file.localeCompare(b.file))
}

// The original is put away before the tree is touched.
function openJournal(file, tree, id, original, mutant) {
    const record = recordOf(file)
    fs.mkdirSync(record, { recursive: true })
    fs.writeFileSync(path.join(record, 'original'), original)
    fs.writeFileSync(path.join(record, 'mutant'), mutant)
    const meta = path.join(record, 'meta.json')
    const note = JSON.stringify({ file, tree, id, started: new Date().toISOString(), pid: process.pid }, null, 2) + '\n'
    fs.writeFileSync(`${meta}.tmp`, note)
    fs.renameSync(`${meta}.tmp`, meta)
    return record
}

// A record goes; what is named in `kept` stays in its place.
function removeRecord(record, kept = []) {
    for (const name of fs.readdirSync(record)) {
        if (!kept.includes(name)) fs.rmSync(path.join(record, name), { force: true })
    }
    if (kept.length === 0) fs.rmSync(record, { recursive: true, force: true })
}

// The original goes back into the file and is read back. False — with the record left in place —
// when it did not go: the file is then still what the run left in it, and the next run says so.
function putBack(file, original, record) {
    try {
        const current = fs.readFileSync(file)
        if (!current.equals(original)) {
            fs.writeFileSync(file, original)
            if (!fs.readFileSync(file).equals(original)) return { ok: false, why: 'it does not read back as the original' }
        }
    } catch (error) {
        return { ok: false, why: error.code ? `${error.code} — ${error.message}` : error.message }
    }
    try {
        removeRecord(record)
    } catch (error) {
        return { ok: true, left: `${record} could not be taken away (${error.code || error.message}) — it stops the next run while its meta.json is there; --restore takes it` }
    }
    return { ok: true }
}

// --restore: every record is put right. Where the file still holds the mutant — or anything else,
// which is kept in the record as `found` — the original goes back, and the record goes. A file
// that is not there, or does not take the original, keeps its record, and the next run is stopped
// by it as before. A record whose run is still going is not touched: the file is in that run's
// hands. False when a record stays.
function restoreJournal(say) {
    const records = readJournal()
    if (records.length === 0) { say('journal: no whole record — nothing to restore'); return true }
    let clear = true
    for (const { record, file, id, pid, started } of records) {
        // Since Qwen2API-mhz (2026-11-30): found by the reading review — --restore during a run that
        // is going on would put the original under the mutant in that run's hands. Since Qwen2API-a85
        // (2026-12-01) a pid the system has since given to another process is not the run any more:
        // the record is restored over it, said in the output.
        if (alive(pid)) {
            if (runAlive(pid, started)) {
                say(`journal: NOT RESTORED — ${file} (mutant ${id}): the run that wrote the record (pid ${pid}, started ${started}) is still going, and is not interfered with. Run --restore when it has ended. If no such run is going on — the pid may have been given to another process — put the original from ${path.join(record, 'original')} back yourself and delete ${record}`)
                clear = false
                continue
            }
            const began = processStartMs(pid)
            say(`journal: the pid ${pid} now belongs to another process (began ${began === null ? 'at an unknown time' : new Date(began).toISOString()}) — the run that wrote the record has ended; the record is restored over it (mutant ${id})`)
        }
        const mutantFile = path.join(record, 'mutant')
        try {
            const original = fs.readFileSync(path.join(record, 'original'))
            const current = fs.existsSync(file) ? fs.readFileSync(file) : null
            if (!current) {
                say(`journal: NOT RESTORED — ${file} is not there (mutant ${id}): the original is kept in ${record}; the next run is stopped by it until the directory is deleted`)
                clear = false
            } else if (current.equals(original)) {
                say(`journal: ${file} holds the original already (mutant ${id})`)
                removeRecord(record)
            } else {
                const held = fs.existsSync(mutantFile) && current.equals(fs.readFileSync(mutantFile)) ? 'it still held the mutant' : null
                if (!held) fs.writeFileSync(path.join(record, 'found'), current)
                fs.writeFileSync(file, original)
                say(`journal: restored ${file} — ${held || 'it held neither the original nor the mutant; that is kept in the record as `found`'} (mutant ${id})`)
                removeRecord(record, held ? [] : ['found'])
            }
        } catch (error) {
            say(`journal: NOT RESTORED — ${file} (mutant ${id}): ${error.code || error.message}; the record ${record} stays — when the file is right, delete it by hand; otherwise free the path and run with --restore again`)
            clear = false
        }
    }
    return clear
}

// What one run came to. The TAP reporter is asked for; the lines of the spec reporter are read as
// well, in case a runtime answers with it.
//   green — ended with 0, and a test passed; red — ended with anything else, or crashed;
//   hang — did not end within the ceiling; empty — ended with 0, reported, and no test passed;
//   silent — ended with 0 and reported nothing (the gate calls that a failed file).
function judge(run) {
    const out = `${run.stdout || ''}${run.stderr || ''}`
    // The last line of a count wins, as with the gate: a test may print one of the same shape.
    const count = name => Number([...out.matchAll(new RegExp(`^(?:#|ℹ) ${name} (\\d+)\\r?$`, 'gm'))].at(-1)?.[1] ?? NaN)
    const tap = [...out.matchAll(/^\s*not ok \d+ - (.+?)\r?$/gm)].map(match => match[1].replace(/\s+# (?:TODO|SKIP).*$/i, '').trim())
    const spec = [...out.matchAll(/^\s*✖ (.+?)(?: \([\d.]+ms\))?\r?$/gm)].map(match => match[1])
    const failed = [...new Set([...tap, ...spec])].filter(name => name !== '' && !/^failing tests?:?$/.test(name)).slice(0, 6)
    const passed = count('pass')
    let status = 'red'
    if (run.error && run.error.code === 'ETIMEDOUT') status = 'hang'
    else if (run.status === 0) status = Number.isNaN(passed) ? 'silent' : (passed > 0 ? 'green' : 'empty')
    // Since Qwen2API-mhz (2026-11-30): what a red run said when it named no failing test — the
    // error of the launch, or the first line of its stderr.
    const firstLine = (run.stderr || '').split('\n').find(line => line.trim() !== '')
    return { status, failed, code: run.error?.code, said: firstLine?.trim(), skipped: count('skipped'), todo: count('todo') }
}

// Each test of the list in its own node process, the way the gate runs a file (tools/test-gate.js):
// in the tree, with the environment of CI.
function runTests(tree, entries, timeoutMs) {
    const env = { ...process.env, ...CI_ENV }
    return entries.map(entry => {
        const { file, pattern } = entryOf(entry)
        const args = ['--test', '--test-isolation=none', '--test-force-exit', '--test-reporter=tap']
        // Since Qwen2API-mhz (2026-11-30): in one argument — a pattern that opens with a dash would
        // else be read as an option.
        if (pattern) args.push(`--test-name-pattern=${pattern}`)
        const started = Date.now()
        // SIGKILL: a test that answers SIGTERM keeps the run waiting.
        const run = spawnSync(process.execPath, [...args, file], {
            cwd: tree, env, timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
        })
        return { file, pattern, ms: Date.now() - started, limit: timeoutMs, ...judge(run) }
    })
}

// The files node parses: a mutant of one is looked at for its syntax before its tests run.
const JS = /\.(?:js|cjs|mjs)$/

// Null when the file parses; if not, the first line of node's complaint.
function parses(file) {
    const run = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 30000 })
    if (run.error) return `${run.error.code} from node --check`
    return run.status === 0 ? null : `${(run.stderr || '').split('\n').find(line => /Error/.test(line)) || `node --check ended with ${run.status}`}`
}

const label = ({ file, pattern }) => (pattern ? `${file} /${pattern}/` : file)

const outcome = result => {
    // A red run that named no failing test says what it did say.
    const unnamed = result.status === 'red' && result.failed.length === 0 ? ` — ${result.code || result.said || 'no failing test is named'}` : ''
    const aside = [result.skipped > 0 && `${result.skipped} skipped`, result.todo > 0 && `${result.todo} todo`].filter(Boolean).join(', ')
    return {
        green: `green (${result.ms} ms${aside ? `; ${aside}` : ''})`,
        red: `RED: ${result.failed.join(' | ')}${unnamed}`,
        hang: `HANG: not ended within the limit of ${result.limit} ms (stopped at ${result.ms} ms)`,
        empty: 'EMPTY: no test passed',
        silent: 'SILENT: ended with 0 before reporting anything'
    }[result.status]
}

function main(argv, lines) {
    const { options, positional, error } = parseArgs(argv)
    const say = text => { lines.push(text); console.log(text) }
    // Ends the run: the note goes to stderr as well — with the usage when the arguments are at
    // fault — and the lines go to --out; the code is the run's.
    const finish = (code, note) => {
        if (note) {
            lines.push(note)
            console.error(`${note}${code === ARGS ? `\n${USAGE}` : ''}`)
        }
        if (options.out) {
            try {
                fs.writeFileSync(options.out, lines.join('\n') + '\n')
            } catch (failure) {
                console.error(`--out ${options.out} cannot be written: ${failure.message}`)
                process.exit(code === OK ? ARGS : code)
            }
        }
        process.exit(code)
    }
    if (error) return finish(ARGS, error)

    // Since Qwen2API-mhz (2026-11-30): a record in the journal stops everything but --restore —
    // a tree that may hold a mutant is not judged, and not even looked at.
    if (options.restore) {
        if (!restoreJournal(say)) return finish(NOT_RESTORED)
        if (positional.length === 0) return finish(OK)
    } else {
        const records = readJournal()
        if (records.length > 0) {
            say(`STOP: the journal of a run that did not end is in ${journalDir()} — the tree may still hold a mutant:`)
            for (const { file, id, started, pid } of records) {
                say(`  ${file} (mutant ${id}, started ${started}, pid ${pid}${runAlive(pid, started) ? ' — still going' : ''})`)
            }
            say('Nothing is judged. Run with --restore to put the original back — once no run that wrote a record is going on.')
            return finish(NOT_RESTORED)
        }
    }
    if (positional.length !== 2) {
        return finish(ARGS, `the tree and the spec module are both wanted${options.restore ? ' — or neither, to only restore' : ''}`)
    }
    const tree = path.resolve(positional[0])
    if (!fs.existsSync(tree) || !fs.statSync(tree).isDirectory()) return finish(ARGS, `${positional[0]} is not a directory`)
    let spec
    try { spec = require(path.resolve(positional[1])) } catch (failure) { return finish(ARGS, `the spec cannot be loaded: ${failure.message}`) }
    const wrong = specError(spec, tree)
    if (wrong) return finish(ARGS, `the spec: ${wrong}`)
    const picked = options.only.length > 0 ? select(spec, options.only) : { chosen: spec }
    if (picked.error) return finish(ARGS, picked.error)
    const { chosen } = picked
    // A value that is not a positive number of milliseconds means the ceiling above.
    const asked = Number(process.env.MUTATE_RUN_TIMEOUT_MS)
    const timeoutMs = Number.isFinite(asked) && asked > 0 ? asked : RUN_TIMEOUT_MS

    if (options.check) {
        say(`check: ${chosen.length} mutant(s) — the anchors alone; nothing is touched, nothing is run`)
        let bad = 0
        for (const mutant of chosen) {
            const found = anchorCount(tree, mutant.file, mutant.find)
            if (found !== 1) bad += 1
            const said = found === 1 ? 'unique' : typeof found === 'number' ? `${found} times` : 'not read'
            say(`  ${said.padEnd(9)} ${mutant.id} [${mutant.file}]${typeof found === 'string' ? `: ${found}` : ''}`)
        }
        say(bad === 0 ? 'all anchors unique' : `${bad} of ${chosen.length} anchor(s) not unique`)
        return finish(bad === 0 ? OK : ESCAPED)
    }

    try {
        fs.mkdirSync(journalDir(), { recursive: true })
    } catch (failure) {
        return finish(ARGS, `the journal cannot be made in ${journalDir()}: ${failure.message}`)
    }

    // Since Qwen2API-mhz (2026-11-30): the control first — every group of tests once, on the tree
    // as it is. A mutant "caught" by a test that is red on its own proves nothing.
    const groups = new Map()
    for (const mutant of chosen) {
        const key = JSON.stringify(mutant.tests)
        if (!groups.has(key)) groups.set(key, mutant.tests)
    }
    say(`control: ${groups.size} test group(s), the tree as it is`)
    let red = false
    for (const tests of groups.values()) {
        for (const result of runTests(tree, tests, timeoutMs)) {
            say(`  ${label(result)} -> ${outcome(result)}`)
            if (result.status !== 'green') red = true
        }
    }
    if (red) return finish(RED_CONTROL, 'STOP: the control is not green — nothing is judged.')

    // The originals too: a file node cannot parse as it is makes every mutant of it BROKEN.
    const unparsed = new Map()
    for (const mutant of chosen) {
        if (!JS.test(mutant.file) || unparsed.has(mutant.file)) continue
        const why = parses(path.resolve(tree, mutant.file))
        if (why) unparsed.set(mutant.file, why)
    }
    for (const [file, why] of unparsed) say(`  ${file} does not parse as it is (${why}): its mutants are BROKEN, their tests are not run`)

    let caught = 0
    let escaped = 0
    let broken = 0
    for (const mutant of chosen) {
        const file = path.resolve(tree, mutant.file)
        if (unparsed.has(mutant.file)) {
            broken += 1
            say(`BROKEN    ${mutant.id} [${mutant.file}]: the file does not parse as it is — its tests are not run, it is judged neither way`)
            continue
        }
        let original
        try {
            original = fs.readFileSync(file)
        } catch (failure) {
            escaped += 1
            say(`ESCAPED  ${mutant.id} [${mutant.file}]: the file cannot be read (${failure.code || failure.message})`)
            continue
        }
        const found = original.toString('utf8').split(mutant.find).length - 1
        if (found !== 1) {
            escaped += 1
            say(`ESCAPED  ${mutant.id} [${mutant.file}]: the anchor is found ${found} times — its tests are not run`)
            continue
        }
        const mutated = Buffer.from(original.toString('utf8').replace(mutant.find, () => mutant.replace), 'utf8')
        let record
        try {
            record = openJournal(file, tree, mutant.id, original, mutated)
        } catch (failure) {
            return finish(ARGS, `STOP: the journal cannot be written in ${journalDir()} (${failure.message}) — the tree was not touched.`)
        }
        // The file goes back whatever the run comes to.
        let results = []
        let failure = null
        let unparses = null
        let back
        try {
            fs.writeFileSync(file, mutated)
            if (JS.test(mutant.file)) unparses = parses(file)
            if (!unparses) results = runTests(tree, mutant.tests, timeoutMs)
        } catch (error) {
            failure = error
        } finally {
            back = putBack(file, original, record)
        }
        if (!back.ok) {
            say(`NOT RESTORED ${mutant.id} [${mutant.file}]: ${back.why}`)
            return finish(NOT_RESTORED, `STOP: the original is in ${record}; free the file and run with --restore.`)
        }
        if (back.left) say(back.left)
        if (failure) return finish(ARGS, `STOP: the run failed — ${failure.message}; the file is back.`)
        if (unparses) {
            // Caught by the loading of the test and by nothing else: a fault of the spec, judged
            // neither way.
            broken += 1
            say(`BROKEN    ${mutant.id} [${mutant.file}]: the mutated file does not parse (${unparses}) — its tests are not run, it is judged neither way`)
            continue
        }
        // Caught by a red, a hanging or a silent run only: a run in which nothing passed says
        // nothing.
        const first = results.find(result => result.status === 'red' || result.status === 'hang' || result.status === 'silent')
        const empty = results.filter(result => result.status === 'empty')
        if (first) {
            caught += 1
            say(`caught   ${mutant.id} [${mutant.file}] by ${label(first)}: ${outcome(first)}`)
        } else {
            escaped += 1
            say(`ESCAPED  ${mutant.id} [${mutant.file}]${empty.length > 0 ? ` — no test passed in ${empty.map(label).join(', ')}` : ''}`)
        }
    }
    say(`mutants: caught ${caught}, escaped ${escaped}${broken > 0 ? `, broken ${broken}` : ''}`)
    if (broken > 0) return finish(ARGS, `${broken} mutant(s) of the spec break the syntax of their file, or are in a file that does not parse — fix the spec and run again.`)
    return finish(escaped === 0 ? OK : ESCAPED)
}

if (require.main === module) {
    const lines = []
    try {
        main(process.argv.slice(2), lines)
    } catch (error) {
        // Since Qwen2API-mhz (2026-11-30): a failure of the runner itself is not "some escaped".
        const note = `STOP: the runner failed — ${error.stack || error.message}`
        lines.push(note)
        console.error(note)
        const { options } = parseArgs(process.argv.slice(2))
        if (options.out) {
            try { fs.writeFileSync(options.out, lines.join('\n') + '\n') } catch { /* nothing more to tell */ }
        }
        process.exit(ARGS)
    }
}

module.exports = { parseArgs, specError, select, judge, anchorCount, recordOf, journalDir }
