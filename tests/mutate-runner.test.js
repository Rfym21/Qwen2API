const { test, beforeEach, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')

const runner = path.join(__dirname, '..', 'tools', 'mutate.js')
const { parseArgs, specError, select, judge, anchorCount, recordOf } = require(runner)

// How the mutation runner judges a spec, and what it does to the tree it runs on (Qwen2API-mhz).
//
// A small tree is made in a temporary directory — modules, their tests, and test files of one
// behaviour each — and the runner is run on it as a tool, in its own process. The system's
// temporary directory of that process is one of this test's own, so that the journal — which the
// runner keeps there — never meets a record of the machine's.

// A pid that is no one's, on Windows and on Linux alike: the "run" of a record written by hand.
const NOBODY = 2147483647

const CRLF = String.fromCharCode(13, 10)

const MODULE = [
    "'use strict'",
    '// The module of the small tree.',
    'const add = (a, b) => a + b',
    'const loop = n => { for (let i = 0; i < n; i += 1) {} }',
    "const VERSION = '1.0'",
    'module.exports = { add, loop, VERSION }',
    ''
].join('\n')

const FILES = {
    'src/calc.js': MODULE,
    'tests/calc.test.js': [
        "const { test } = require('node:test')",
        "const assert = require('node:assert/strict')",
        "const calc = require('../src/calc')",
        "test('add adds', () => { assert.equal(calc.add(2, 3), 5) })",
        "test('loop finishes', () => { calc.loop(3) })",
        ''
    ].join('\n'),
    // Red on its own.
    'tests/red.test.js': [
        "const { test } = require('node:test')",
        "const assert = require('node:assert/strict')",
        "test('red on its own', () => { assert.equal(1, 2) })",
        ''
    ].join('\n'),
    'tests/hang.test.js': "const { test } = require('node:test')\ntest('never ends', () => new Promise(() => {}))\n",
    // Ends the process with 0 before reporting anything.
    'tests/quiet.test.js': 'process.exit(0)\n',
    // Counts, in a file of the tree, how often it ran.
    'tests/marker.test.js': [
        "const { test } = require('node:test')",
        "const fs = require('node:fs')",
        "const path = require('node:path')",
        "const file = path.join(__dirname, '..', 'marker.txt')",
        "test('marker', () => { fs.writeFileSync(file, String(Number(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 0) + 1)) })",
        ''
    ].join('\n'),
    // Skips itself while the module is wrong: nothing fails — and nothing passes.
    'tests/skip.test.js': [
        "const { test } = require('node:test')",
        "const calc = require('../src/calc')",
        "test('while the module is right', { skip: calc.add(2, 3) !== 5 }, () => {})",
        ''
    ].join('\n'),
    // One test skipped for good, one that passes: a green run is told with what it left out.
    'tests/skip-always.test.js': [
        "const { test } = require('node:test')",
        "test('always skipped', { skip: true }, () => {})",
        "test('passes', () => {})",
        ''
    ].join('\n'),
    // Ends the process with 0 before reporting anything, while the module is wrong.
    'tests/silent.test.js': [
        "const { test } = require('node:test')",
        "const calc = require('../src/calc')",
        "test('quiet while the module is right', () => { if (calc.add(2, 3) !== 5) process.exit(0) })",
        ''
    ].join('\n'),
    // While the module is wrong, a directory stands in its place: the original cannot go back.
    'tests/directory.test.js': [
        "const { test } = require('node:test')",
        "const fs = require('node:fs')",
        "const path = require('node:path')",
        "const calc = require('../src/calc')",
        "test('a directory stands in the module', () => {",
        "    if (calc.add(2, 3) === 5) return",
        "    fs.rmSync(path.join(__dirname, '..', 'src', 'calc.js'))",
        "    fs.mkdirSync(path.join(__dirname, '..', 'src', 'calc.js'))",
        '})',
        ''
    ].join('\n'),
    // Writes down what the journal holds while it runs, to the file named in PROBE_FILE.
    'tests/probe.test.js': [
        "const { test } = require('node:test')",
        "const fs = require('node:fs')",
        "const os = require('node:os')",
        "const path = require('node:path')",
        "const crypto = require('node:crypto')",
        "test('probe', () => {",
        "    if (!process.env.PROBE_FILE) return",
        "    const dir = path.join(os.tmpdir(), 'qwen2api-mutate')",
        "    const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12)",
        "    const records = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])",
        "        .map(name => ({ original: digest(path.join(dir, name, 'original')), mutant: digest(path.join(dir, name, 'mutant')) }))",
        "    fs.appendFileSync(process.env.PROBE_FILE, JSON.stringify({ records, file: digest(path.join(__dirname, '..', 'src', 'calc.js')) }) + '\\n')",
        '})',
        ''
    ].join('\n'),
    // With CRLF line endings.
    'src/crlf.js': [
        "'use strict'",
        '// The module with CRLF line endings.',
        'const twice = n => n * 2',
        'module.exports = { twice }',
        ''
    ].join(CRLF),
    'tests/crlf.test.js': [
        "const { test } = require('node:test')",
        "const assert = require('node:assert/strict')",
        "const { twice } = require('../src/crlf')",
        "test('twice doubles', () => { assert.equal(twice(2), 4) })",
        ''
    ].join('\n'),
    // Not JavaScript: node cannot parse it as it is.
    'src/broken.js': 'const = ;\n'
}

const CALC = 'tests/calc.test.js'
const PROBED = [CALC, 'tests/probe.test.js']
const CAUGHT = { id: 'C1 add subtracts', file: 'src/calc.js', find: 'a + b', replace: 'a - b', tests: [CALC] }
// The second anchor holds the first: in a tree still carrying C1 it is found nowhere.
const LONGER = { id: 'C2 the whole of add', file: 'src/calc.js', find: '(a, b) => a + b', replace: '(a, b) => a - b', tests: [CALC] }
const UNSEEN = { id: 'U1 version', file: 'src/calc.js', find: "'1.0'", replace: "'1.1'", tests: [CALC] }
const NEVER_ENDS = { id: 'N1 loop never ends', file: 'src/calc.js', find: 'i < n', replace: 'true', tests: [CALC] }
// A replacement holding what a string replacement would read: it must go into the file as written.
const DOLLARS = 'a - b /* $& $1 $$ */'
const DOLLAR = { id: 'D1 dollars kept as written', file: 'src/calc.js', find: 'a + b', replace: DOLLARS, tests: PROBED }

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mutate-runner-'))
const tree = path.join(home, 'tree')
const journal = path.join(home, 'qwen2api-mutate')
const moduleFile = path.join(tree, 'src', 'calc.js')
const marker = path.join(tree, 'marker.txt')
const probe = path.join(home, 'probe.txt')
const out = path.join(home, 'out', 'caught.txt')
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12)
const mutated = () => MODULE.split('a + b').join('a - b')

for (const [name, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(tree, name)), { recursive: true })
    fs.writeFileSync(path.join(tree, name), text)
}
fs.mkdirSync(path.dirname(out), { recursive: true })

// Every test starts from the tree as written, with no marker and no journal.
beforeEach(() => {
    if (fs.existsSync(moduleFile) && fs.statSync(moduleFile).isDirectory()) fs.rmdirSync(moduleFile, { maxRetries: 5 })
    fs.writeFileSync(moduleFile, MODULE)
    fs.rmSync(marker, { force: true, maxRetries: 5 })
    fs.rmSync(journal, { recursive: true, force: true, maxRetries: 5 })
})
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

// A spec of the small tree, as a module on disk.
const spec = (name, mutants) => {
    const file = path.join(home, 'specs', `${name}.js`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `module.exports = ${JSON.stringify(mutants, null, 2)}\n`)
    return file
}

// The ceiling on a hang, low: a hanging test costs three seconds, not four minutes. A test that
// is to end does so in a small part of that — on a loaded machine too, where a child of node
// takes a few times longer than on an idle one.
const SOON = '3000'

// The runner as a tool, in its own process; the system's temporary directory is the test's own.
const run = (args, env = {}) => {
    const result = spawnSync(process.execPath, [runner, ...args], {
        cwd: home, encoding: 'utf8', timeout: 60000,
        env: { ...process.env, TEMP: home, TMP: home, TMPDIR: home, ...env }
    })
    if (result.error) throw result.error
    return { code: result.status, lines: result.stdout.split('\n').filter(line => line !== ''), err: result.stderr }
}

// The records that stop a run: a directory of the journal with its meta.json.
const recordsLeft = () => (fs.existsSync(journal) && fs.statSync(journal).isDirectory() ? fs.readdirSync(journal) : [])
    .filter(name => fs.existsSync(path.join(journal, name, 'meta.json')))

// A record as the runner leaves it when it is stopped hard — written by hand, in its format: the
// directory named by the file's real path, `original`, `mutant`, and `meta.json`. The `started` of
// the records by hand is of a day gone by, save where a test needs it fresh: since Qwen2API-a85
// the runner reads when the pid's process began, and a record written before that is another
// process's.
const writeRecord = (file, original, mutant, id, pid = NOBODY, started = '2026-11-30T19:00:00.000Z') => {
    let reached = file
    try { reached = fs.realpathSync.native(file) } catch { /* gone: named as it was */ }
    const record = path.join(journal, crypto.createHash('sha256').update(reached).digest('hex').slice(0, 16))
    fs.mkdirSync(record, { recursive: true })
    fs.writeFileSync(path.join(record, 'original'), original)
    fs.writeFileSync(path.join(record, 'mutant'), mutant)
    fs.writeFileSync(path.join(record, 'meta.json'), JSON.stringify({ file, tree, id, started, pid }, null, 2) + '\n')
    return record
}

// The run of the caught mutants, with the probe of the journal on — shared by the three tests below.
let caughtRun = null
const caught = () => {
    caughtRun ??= run([tree, spec('caught', [{ ...CAUGHT, tests: PROBED }, DOLLAR]), '--out', out], { PROBE_FILE: probe })
    return caughtRun
}

test('a mutant that a test turns red is caught, with the test and its failing test named; the code is 0', () => {
    const { code, lines } = caught()
    assert.equal(code, 0)
    assert.ok(lines.includes('control: 1 test group(s), the tree as it is'))
    assert.ok(lines.some(line => line.startsWith(`  ${CALC} -> green (`)), lines.join('\n'))
    assert.ok(lines.some(line => line.startsWith(`caught   C1 add subtracts [src/calc.js] by ${CALC}: RED: add adds`)), lines.join('\n'))
    assert.equal(lines.at(-1), 'mutants: caught 2, escaped 0')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE, 'the file is back')
    assert.deepEqual(recordsLeft(), [], 'and no record is left after the run')
    // --out has the lines of the run.
    assert.equal(fs.readFileSync(out, 'utf8'), lines.join('\n') + '\n')
})

test('the original is put away before the tree is touched, with the mutant as written — one holding $& and $1 too', () => {
    caught()
    const seen = fs.readFileSync(probe, 'utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line))
    assert.equal(seen.length, 3, 'one line per run of the test: the control, then each mutant')
    // The control: the tree as it is, and nothing in the journal.
    assert.deepEqual(seen[0], { records: [], file: digest(MODULE) })
    // A mutant: the tree holds the mutant, the journal the original and the mutant.
    assert.deepEqual(seen[1], { records: [{ original: digest(MODULE), mutant: digest(mutated()) }], file: digest(mutated()) })
    const written = MODULE.split('a + b').join(DOLLARS)
    assert.deepEqual(seen[2], { records: [{ original: digest(MODULE), mutant: digest(written) }], file: digest(written) },
        'what the spec wrote for the replacement is what the file got')
})

test('a mutant of what no test looks at is escaped, and the code is 1', () => {
    const { code, lines } = run([tree, spec('unseen', [CAUGHT, UNSEEN]), '--only', 'U1'])
    assert.equal(code, 1)
    assert.ok(lines.includes('ESCAPED  U1 version [src/calc.js]'), lines.join('\n'))
    assert.ok(!lines.some(line => line.includes('C1 add subtracts')), '--only U1 leaves C1 out')
    assert.equal(lines.at(-1), 'mutants: caught 0, escaped 1')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('an anchor found zero times or two is escaped with the count said, and its tests are not run', () => {
    const nowhere = { id: 'A0 nowhere', file: 'src/calc.js', find: 'NOT IN THE FILE', replace: '', tests: ['tests/marker.test.js'] }
    const twice = { id: 'A2 twice', file: 'src/calc.js', find: '=>', replace: '->', tests: ['tests/marker.test.js'] }
    const { code, lines } = run([tree, spec('anchors', [twice, nowhere, CAUGHT])])
    assert.equal(code, 1)
    assert.ok(lines.includes('ESCAPED  A2 twice [src/calc.js]: the anchor is found 2 times — its tests are not run'), lines.join('\n'))
    assert.ok(lines.includes('ESCAPED  A0 nowhere [src/calc.js]: the anchor is found 0 times — its tests are not run'), lines.join('\n'))
    // Their group was run once — the control, unmutated — and not once more for either of them.
    assert.equal(fs.readFileSync(marker, 'utf8'), '1', 'the tests of an anchor that is not there did not run')
    assert.equal(lines.at(-1), 'mutants: caught 1, escaped 2')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('the file is back after each mutant, not only after the run', () => {
    const { code, lines } = run([tree, spec('two', [CAUGHT, LONGER])])
    assert.equal(code, 0)
    assert.equal(lines.filter(line => line.startsWith('caught   ')).length, 2, lines.join('\n'))
    assert.equal(lines.at(-1), 'mutants: caught 2, escaped 0')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a file with CRLF line endings is judged through an anchor of one line, and goes back byte for byte', () => {
    const file = path.join(tree, 'src', 'crlf.js')
    const before = fs.readFileSync(file)
    const { code, lines } = run([tree, spec('crlf', [{ id: 'R1 twice halves', file: 'src/crlf.js', find: 'n * 2', replace: 'n / 2', tests: ['tests/crlf.test.js'] }])])
    assert.equal(code, 0)
    assert.ok(lines.some(line => line.startsWith('caught   R1 twice halves [src/crlf.js] by tests/crlf.test.js: RED: twice doubles')), lines.join('\n'))
    assert.ok(fs.readFileSync(file).equals(before), 'the CRLF file is back as the bytes it was')
})

test('a red control stops the run: nothing is judged, nothing is touched, the code is 2', () => {
    const { code, lines, err } = run([tree, spec('red', [{ ...CAUGHT, tests: [CALC, 'tests/red.test.js'] }])])
    assert.equal(code, 2)
    assert.ok(lines.includes('  tests/red.test.js -> RED: red on its own'), lines.join('\n'))
    assert.equal(lines.filter(line => /^(caught|ESCAPED|NOT RESTORED)/.test(line)).length, 0, lines.join('\n'))
    assert.ok(!lines.some(line => line.startsWith('mutants:')), 'no mutant was judged')
    assert.ok(err.includes('nothing is judged'))
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a control that hangs stops the run the same way, and the line names the limit', () => {
    const { code, lines, err } = run([tree, spec('hung', [{ ...CAUGHT, tests: ['tests/hang.test.js'] }])], { MUTATE_RUN_TIMEOUT_MS: SOON })
    assert.equal(code, 2)
    assert.ok(lines.some(line => line.startsWith(`  tests/hang.test.js -> HANG: not ended within the limit of ${SOON} ms (stopped at `)), lines.join('\n'))
    assert.ok(err.includes('nothing is judged'))
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a control in which no test passed stops the run the same way: a pattern that fits no test', () => {
    const { code, lines, err } = run([tree, spec('nothing', [{ ...CAUGHT, tests: [[CALC, 'fits no test']] }])])
    assert.equal(code, 2)
    assert.ok(lines.includes(`  ${CALC} /fits no test/ -> EMPTY: no test passed`), lines.join('\n'))
    assert.ok(err.includes('nothing is judged'))
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a control that ended with 0 before reporting anything stops the run the same way', () => {
    const { code, lines, err } = run([tree, spec('quiet', [{ ...CAUGHT, tests: ['tests/quiet.test.js'] }])])
    assert.equal(code, 2)
    assert.ok(lines.includes('  tests/quiet.test.js -> SILENT: ended with 0 before reporting anything'), lines.join('\n'))
    assert.ok(err.includes('nothing is judged'))
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a hang under a mutant is caught, and marked so', () => {
    const { code, lines } = run([tree, spec('never-ends', [NEVER_ENDS])], { MUTATE_RUN_TIMEOUT_MS: SOON })
    assert.equal(code, 0)
    assert.ok(lines.some(line => line.startsWith(`caught   N1 loop never ends [src/calc.js] by ${CALC}: HANG: not ended within the limit of ${SOON} ms`)), lines.join('\n'))
    assert.equal(lines.at(-1), 'mutants: caught 1, escaped 0')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a run under a mutant that ended with 0 before reporting anything is caught — the process was made to leave — and marked so', () => {
    const { code, lines } = run([tree, spec('silent', [{ ...CAUGHT, tests: ['tests/silent.test.js'] }])])
    assert.equal(code, 0)
    assert.ok(lines.some(line => line.startsWith('caught   C1 add subtracts [src/calc.js] by tests/silent.test.js: SILENT: ended with 0 before reporting anything')), lines.join('\n'))
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a test given as [file, test name pattern] runs that test alone: what the pattern picks decides', () => {
    const byAdd = run([tree, spec('pattern-add', [{ ...CAUGHT, tests: [[CALC, 'add adds']] }])])
    assert.equal(byAdd.code, 0)
    assert.ok(byAdd.lines.some(line => line.startsWith(`caught   C1 add subtracts [src/calc.js] by ${CALC} /add adds/: RED: add adds`)), byAdd.lines.join('\n'))
    const byLoop = run([tree, spec('pattern-loop', [{ ...CAUGHT, tests: [[CALC, 'loop finishes']] }])])
    assert.equal(byLoop.code, 1)
    assert.ok(byLoop.lines.includes('ESCAPED  C1 add subtracts [src/calc.js]'), byLoop.lines.join('\n'))
    // A pattern that opens with a dash is still a pattern — and fits nothing: it reached node as
    // the pattern, not as an option of its own.
    const dashed = run([tree, spec('pattern-dash', [{ ...CAUGHT, tests: [[CALC, '-nothing-']] }])])
    assert.equal(dashed.code, 2, 'the control ran no test')
    assert.ok(dashed.lines.includes(`  ${CALC} /-nothing-/ -> EMPTY: no test passed`), dashed.lines.join('\n'))
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a green control says what it left out: the tests skipped, the ones marked todo', () => {
    const { code, lines } = run([tree, spec('aside', [{ ...CAUGHT, tests: ['tests/skip-always.test.js'] }])])
    assert.equal(code, 1, 'a skipped test and a passing one catch nothing: escaped')
    assert.ok(lines.some(line => line.startsWith('  tests/skip-always.test.js -> green (') && line.endsWith('; 1 skipped)')), lines.join('\n'))
})

test('a test that skips itself under the mutant lets it go: nothing failed, so nothing caught it — and that is said', () => {
    const { code, lines } = run([tree, spec('skips', [{ ...CAUGHT, tests: ['tests/skip.test.js'] }])])
    assert.equal(code, 1)
    assert.ok(lines.includes('ESCAPED  C1 add subtracts [src/calc.js] — no test passed in tests/skip.test.js'), lines.join('\n'))
    assert.equal(lines.at(-1), 'mutants: caught 0, escaped 1')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a mutant that breaks the syntax of its file is BROKEN: the loading of the test would catch it, and nothing else — its tests are not run, it is judged neither way, the code is 3', () => {
    const braceGone = {
        id: 'B1 brace gone', file: 'src/calc.js',
        find: 'const loop = n => { for (let i = 0; i < n; i += 1) {} }', replace: 'const loop = n => { for (let i = 0; i < n; i += 1) {',
        tests: ['tests/marker.test.js']
    }
    const { code, lines, err } = run([tree, spec('broken', [CAUGHT, braceGone])])
    assert.equal(code, 3)
    assert.ok(lines.some(line => line.startsWith('caught   C1 add subtracts [src/calc.js] by ')), lines.join('\n'))
    assert.ok(lines.some(line => line.startsWith('BROKEN    B1 brace gone [src/calc.js]: the mutated file does not parse (') && line.includes('SyntaxError')), lines.join('\n'))
    assert.equal(lines.at(-1), 'mutants: caught 1, escaped 0, broken 1')
    assert.ok(err.includes('1 mutant(s) of the spec break the syntax'), err)
    assert.equal(fs.readFileSync(marker, 'utf8'), '1', 'the control ran its tests once; the broken mutant did not')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
    assert.deepEqual(recordsLeft(), [])
})

test('a file that node cannot parse as it is makes its mutants BROKEN, and the control says so first', () => {
    const inBroken = { id: 'P1 in a broken file', file: 'src/broken.js', find: 'const', replace: 'let', tests: ['tests/marker.test.js'] }
    const { code, lines, err } = run([tree, spec('unparsable', [inBroken])])
    assert.equal(code, 3)
    assert.ok(lines.some(line => line.startsWith('  src/broken.js does not parse as it is (') && line.includes('SyntaxError') && line.endsWith('): its mutants are BROKEN, their tests are not run')), lines.join('\n'))
    assert.ok(lines.includes('BROKEN    P1 in a broken file [src/broken.js]: the file does not parse as it is — its tests are not run, it is judged neither way'), lines.join('\n'))
    assert.equal(lines.at(-1), 'mutants: caught 0, escaped 0, broken 1')
    assert.ok(err.includes('are in a file that does not parse'), err)
    assert.equal(fs.readFileSync(marker, 'utf8'), '1', 'the control ran once; the mutant was not applied')
    assert.equal(fs.readFileSync(path.join(tree, 'src', 'broken.js'), 'utf8'), 'const = ;\n')
})

test('--check tells of every anchor and runs nothing', () => {
    const nowhere = { id: 'A0 nowhere', file: 'src/calc.js', find: 'NOT IN THE FILE', replace: '', tests: ['tests/marker.test.js'] }
    const twice = { id: 'A2 twice', file: 'src/calc.js', find: '=>', replace: '->', tests: ['tests/marker.test.js'] }
    const gone = { id: 'A9 gone', file: 'src/gone.js', find: 'a + b', replace: 'a - b', tests: ['tests/marker.test.js'] }
    const { code, lines } = run([tree, spec('check', [CAUGHT, nowhere, twice, gone]), '--check'])
    assert.equal(code, 1)
    assert.deepEqual(lines, [
        'check: 4 mutant(s) — the anchors alone; nothing is touched, nothing is run',
        '  unique    C1 add subtracts [src/calc.js]',
        '  0 times   A0 nowhere [src/calc.js]',
        '  2 times   A2 twice [src/calc.js]',
        '  not read  A9 gone [src/gone.js]: cannot be read (ENOENT)',
        '3 of 4 anchor(s) not unique'
    ])
    assert.equal(fs.existsSync(marker), false, 'no test ran')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
    assert.deepEqual(recordsLeft(), [], 'no record was made')

    const sound = run([tree, spec('sound', [CAUGHT]), '--check'])
    assert.equal(sound.code, 0)
    assert.equal(sound.lines.at(-1), 'all anchors unique')
})

test('--only takes an id as it is, or a prefix that fits one mutant; what fits none or two is an error of the arguments', () => {
    const mutants = [CAUGHT, UNSEEN, NEVER_ENDS, { ...UNSEEN, id: 'U2 again' }]
    assert.deepEqual(select(mutants, ['U1 version', 'N1']).chosen, [UNSEEN, NEVER_ENDS])
    assert.deepEqual(select(mutants, ['U2', 'U2']).chosen, [mutants[3]], 'the same mutant is taken once')
    assert.match(select(mutants, ['U']).error, /the prefix fits U1 version, U2 again/)
    assert.match(select(mutants, ['nowhere']).error, /no mutant has this id or prefix/)

    const file = spec('only', mutants)
    assert.equal(run([tree, file, '--only', 'nowhere']).code, 3)
    assert.equal(run([tree, file, '--only', 'U']).code, 3)
    assert.equal(run([tree, file, '--only=']).code, 3)
    assert.equal(run([tree, file, '--only=C1 add subtracts', '--check']).code, 0)
})

test('a spec that is not a list of sound mutants is refused before anything runs: the code is 3', () => {
    assert.equal(specError([], tree), 'a non-empty list of mutants is wanted')
    assert.equal(specError('C1', tree), 'a non-empty list of mutants is wanted')
    assert.equal(specError([CAUGHT, CAUGHT], tree), 'mutant 2 (C1 add subtracts): the id is given twice')
    assert.equal(specError([{ ...CAUGHT, file: '../outside.js' }], tree), 'mutant 1 (C1 add subtracts): file "../outside.js" is not inside the tree')
    assert.equal(specError([{ ...CAUGHT, find: '' }], tree), 'mutant 1 (C1 add subtracts): find must be a non-empty string')
    assert.equal(specError([{ ...CAUGHT, replace: null }], tree), 'mutant 1 (C1 add subtracts): replace must be a string')
    assert.equal(specError([{ ...CAUGHT, tests: [] }], tree), 'mutant 1 (C1 add subtracts): tests must be a non-empty list')
    const notATest = 'mutant 1 (C1 add subtracts): a test is a file or a pair [file, test name pattern] — '
    assert.equal(specError([{ ...CAUGHT, tests: [[CALC, 7]] }], tree), `${notATest}["${CALC}",7]`)
    assert.equal(specError([{ ...CAUGHT, tests: [[CALC, '']] }], tree), `${notATest}["${CALC}",""]`, 'an empty pattern would run the whole file')
    assert.equal(specError([{ ...CAUGHT, file: path.join(tree, 'src', 'calc.js') }], tree), null, 'an absolute path inside the tree is inside the tree')
    assert.equal(specError([CAUGHT, UNSEEN], tree), null)

    const markerTest = { ...CAUGHT, tests: ['tests/marker.test.js'] }
    const refused = run([tree, spec('twice-the-id', [markerTest, markerTest])])
    assert.equal(refused.code, 3)
    assert.ok(refused.err.includes('mutant 2 (C1 add subtracts): the id is given twice'))
    assert.ok(refused.err.includes('usage: node tools/mutate.js'))
    assert.equal(run([tree, spec('marker', [markerTest]), '--no-such-flag']).code, 3)
    assert.equal(run([tree, spec('marker', [markerTest]), '--check', '--restore']).code, 3)
    assert.equal(run([tree]).code, 3, 'the spec is wanted as well')
    assert.equal(run([tree, spec('marker', [markerTest]), 'extra']).code, 3, 'and nothing beyond the two')
    assert.equal(run([path.join(home, 'no-such-tree'), spec('marker', [markerTest])]).code, 3)
    assert.equal(run([tree, path.join(home, 'specs', 'no-such-spec.js')]).code, 3)
    assert.equal(fs.existsSync(marker), false, 'no test ran in any of them')
    assert.deepEqual(recordsLeft(), [])
})

test('a failure of the runner itself ends with the code 3, and says so — not with the code of an escaped mutant', () => {
    // The journal cannot be read as a directory: nothing in the runner expects that.
    fs.writeFileSync(journal, 'not a directory')
    const { code, err } = run([tree, spec('caught', [CAUGHT])])
    assert.equal(code, 3)
    assert.ok(err.startsWith('STOP: the runner failed — '), err)
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE, 'the tree was not touched')
})

test('the command line: the flags, their values, and what stands without one', () => {
    const nothing = { only: [], check: false, restore: false, out: null }
    assert.deepEqual(parseArgs(['t', 's.js']), { options: nothing, positional: ['t', 's.js'], error: null })
    assert.deepEqual(parseArgs(['--only', 'A,B ,', 't', '--out', 'o.txt', 's.js', '--check']),
        { options: { only: ['A', 'B'], check: true, restore: false, out: 'o.txt' }, positional: ['t', 's.js'], error: null })
    assert.deepEqual(parseArgs(['--only=C', '--out=o.txt', 't', 's.js']),
        { options: { only: ['C'], check: false, restore: false, out: 'o.txt' }, positional: ['t', 's.js'], error: null })
    assert.deepEqual(parseArgs(['--restore']), { options: { ...nothing, restore: true }, positional: [], error: null })
    assert.equal(parseArgs(['t', 's.js', '--check', '--restore']).error, '--check and --restore do not go together')
    assert.equal(parseArgs(['t', 's.js', '--only']).error, '--only: a value is wanted')
    assert.equal(parseArgs(['t', 's.js', '--only', ' , ']).error, '--only: an id is wanted')
    assert.equal(parseArgs(['t', 's.js', '--out']).error, '--out: a value is wanted')
    assert.equal(parseArgs(['t', 's.js', '--yes']).error, 'unknown option --yes')
})

test('the journal of a run that was stopped hard stops the next one with the file named (the code is 4); --restore puts the original back, and the run goes on', () => {
    fs.writeFileSync(moduleFile, mutated())
    writeRecord(moduleFile, MODULE, mutated(), 'C1 add subtracts')
    const stopped = run([tree, spec('after-stop', [{ ...CAUGHT, tests: ['tests/marker.test.js'] }])])
    assert.equal(stopped.code, 4)
    assert.ok(stopped.lines.includes(`STOP: the journal of a run that did not end is in ${journal} — the tree may still hold a mutant:`), stopped.lines.join('\n'))
    assert.ok(stopped.lines.includes(`  ${moduleFile} (mutant C1 add subtracts, started 2026-11-30T19:00:00.000Z, pid ${NOBODY})`), stopped.lines.join('\n'))
    assert.equal(fs.existsSync(marker), false, 'nothing ran')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), mutated(), 'and nothing was put right on its own')

    const again = run([tree, spec('caught', [CAUGHT]), '--restore'])
    assert.equal(again.code, 0)
    assert.ok(again.lines.includes(`journal: restored ${moduleFile} — it still held the mutant (mutant C1 add subtracts)`), again.lines.join('\n'))
    assert.equal(again.lines.at(-1), 'mutants: caught 1, escaped 0')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
    assert.deepEqual(recordsLeft(), [])
})

test('a record is found through another spelling of the tree: a relative one, and on Windows the path in capitals', () => {
    fs.writeFileSync(moduleFile, mutated())
    writeRecord(moduleFile, MODULE, mutated(), 'C1 add subtracts')
    const mutants = [{ ...CAUGHT, tests: ['tests/marker.test.js'] }]
    const relative = run(['tree', spec('other-case', mutants)])
    assert.equal(relative.code, 4, 'the record is found from a relative spelling')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), mutated(), 'and the tree is left alone')
    if (process.platform === 'win32') {
        const capitals = run([tree.toUpperCase(), spec('other-case', mutants)])
        assert.equal(capitals.code, 4, 'and from the path in capitals')
        assert.ok(capitals.lines.includes(`  ${moduleFile} (mutant C1 add subtracts, started 2026-11-30T19:00:00.000Z, pid ${NOBODY})`), capitals.lines.join('\n'))
        assert.equal(fs.readFileSync(moduleFile, 'utf8'), mutated())
    }
})

test('one file has one record however the tree is spelled: the record of a run spelled another way is the same directory', () => {
    // Each run ends in "not restored" — a directory stands in the module — so its record stays and
    // can be looked at; the one before is taken first.
    const mutants = spec('one-record', [{ ...CAUGHT, tests: [CALC, 'tests/directory.test.js'] }])
    const spellings = ['tree', ...(process.platform === 'win32' ? [tree.toUpperCase()] : [])]
    const names = []
    for (const [at, spelling] of spellings.entries()) {
        if (at > 0) {
            fs.rmdirSync(moduleFile, { maxRetries: 5 })
            fs.writeFileSync(moduleFile, mutated())
            assert.equal(run(['--restore']).code, 0, 'the record of the run before is taken')
        }
        assert.equal(run([spelling, mutants]).code, 4, `the run spelled "${spelling}" ends in "not restored"`)
        assert.deepEqual(recordsLeft().length, 1, `one record after the run spelled "${spelling}"`)
        names.push(recordsLeft()[0])
    }
    assert.equal(new Set(names).size, 1, `one record for one file: ${names.join(', ')}`)
    fs.rmdirSync(moduleFile, { maxRetries: 5 })
    fs.writeFileSync(moduleFile, mutated())
    assert.equal(run(['--restore']).code, 0)
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
})

test('a record whose run is still going is not touched: --restore refuses it with the code 4, and takes it once that run is gone', () => {
    fs.writeFileSync(moduleFile, mutated())
    // The record is written as the run itself writes it — a moment after its process began: the
    // pid's process stood up before the record did (Qwen2API-a85).
    const started = new Date().toISOString()
    const record = writeRecord(moduleFile, MODULE, mutated(), 'C1 add subtracts', process.pid, started)
    const refused = run(['--restore'])
    assert.equal(refused.code, 4)
    assert.ok(refused.lines[0].startsWith(`journal: NOT RESTORED — ${moduleFile} (mutant C1 add subtracts): the run that wrote the record (pid ${process.pid}, started ${started}) is still going, and is not interfered with.`), refused.lines.join('\n'))
    assert.ok(refused.lines[0].includes(`put the original from ${path.join(record, 'original')} back yourself and delete ${record}`), 'and says how it is met')
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), mutated(), 'the file is left to that run')
    assert.equal(fs.existsSync(record), true)

    // The same record, found by a run: said to be still going.
    const found = run([tree, spec('caught', [CAUGHT])])
    assert.equal(found.code, 4)
    assert.ok(found.lines.includes(`  ${moduleFile} (mutant C1 add subtracts, started ${started}, pid ${process.pid} — still going)`), found.lines.join('\n'))
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), mutated())

    // That run is gone (the pid is no one's now): the record is taken.
    writeRecord(moduleFile, MODULE, mutated(), 'C1 add subtracts')
    assert.equal(run(['--restore']).code, 0)
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
    assert.deepEqual(recordsLeft(), [])
})

test('a pid the system has given to another process is not the run: --restore restores over it, and says so (Qwen2API-a85)', () => {
    fs.writeFileSync(moduleFile, mutated())
    // The test process is alive, and stood up long after the record was written — what a reused pid
    // looks like: the run died, and the system handed its pid to this process.
    const started = new Date(Date.now() - 3_600_000).toISOString()
    writeRecord(moduleFile, MODULE, mutated(), 'C1 add subtracts', process.pid, started)
    const restored = run(['--restore'])
    assert.equal(restored.code, 0, restored.lines.join('\n'))
    assert.ok(restored.lines[0].startsWith(`journal: the pid ${process.pid} now belongs to another process (began `) && restored.lines[0].endsWith(`) — the run that wrote the record has ended; the record is restored over it (mutant C1 add subtracts)`), restored.lines.join('\n'))
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
    assert.deepEqual(recordsLeft(), [])
})

test('--restore alone: a file that holds the original already, one that holds neither it nor the mutant, one that is gone — and no whole record', () => {
    const kept = writeRecord(moduleFile, MODULE, mutated(), 'C1 add subtracts')
    const already = run(['--restore'])
    assert.equal(already.code, 0)
    assert.deepEqual(already.lines, [`journal: ${moduleFile} holds the original already (mutant C1 add subtracts)`])
    assert.equal(fs.existsSync(kept), false, 'the record is gone')

    fs.writeFileSync(moduleFile, 'neither the original nor the mutant')
    const other = writeRecord(moduleFile, MODULE, mutated(), 'C1 add subtracts')
    const restored = run(['--restore'])
    assert.equal(restored.code, 0)
    assert.deepEqual(restored.lines, [`journal: restored ${moduleFile} — it held neither the original nor the mutant; that is kept in the record as \`found\` (mutant C1 add subtracts)`])
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
    assert.equal(fs.readFileSync(path.join(other, 'found'), 'utf8'), 'neither the original nor the mutant', 'what stood there is not lost')
    assert.deepEqual(fs.readdirSync(other), ['found'])
    assert.deepEqual(recordsLeft(), [], 'the record no longer stops a run')

    fs.rmSync(moduleFile)
    const gone = writeRecord(moduleFile, MODULE, mutated(), 'C1 add subtracts')
    const missing = run(['--restore'])
    assert.equal(missing.code, 4)
    assert.deepEqual(missing.lines, [`journal: NOT RESTORED — ${moduleFile} is not there (mutant C1 add subtracts): the original is kept in ${gone}; the next run is stopped by it until the directory is deleted`])
    assert.equal(fs.existsSync(gone), true)

    fs.rmSync(journal, { recursive: true, force: true })
    assert.deepEqual(run(['--restore']).lines, ['journal: no whole record — nothing to restore'])
    // Half a record — no meta.json — is no record: it never got as far as the tree.
    fs.mkdirSync(path.join(journal, 'half'), { recursive: true })
    assert.deepEqual(run(['--restore']).lines, ['journal: no whole record — nothing to restore'])
    assert.equal(run([tree, '--restore']).code, 3)
})

test('a file that does not take its original back stops the run with the code 4, and the record stays until --restore', () => {
    const { code, lines, err } = run([tree, spec('directory', [{ ...CAUGHT, tests: [CALC, 'tests/directory.test.js'] }])])
    assert.equal(code, 4)
    assert.ok(lines.some(line => line.startsWith('NOT RESTORED C1 add subtracts [src/calc.js]: ')), lines.join('\n'))
    assert.ok(fs.statSync(moduleFile).isDirectory(), 'what the test put there is left alone')
    assert.deepEqual(recordsLeft().length, 1, 'the record stays')
    const record = path.join(journal, recordsLeft()[0])
    assert.equal(fs.readFileSync(path.join(record, 'original'), 'utf8'), MODULE)
    assert.ok(err.includes(`STOP: the original is in ${record}; free the file and run with --restore.`), err)

    // The path is freed, and the mutant is what stands there: --restore finishes what the run could not.
    fs.rmdirSync(moduleFile, { maxRetries: 5 })
    fs.writeFileSync(moduleFile, mutated())
    const again = run(['--restore'])
    assert.equal(again.code, 0)
    assert.ok(again.lines.includes(`journal: restored ${moduleFile} — it still held the mutant (mutant C1 add subtracts)`), again.lines.join('\n'))
    assert.equal(fs.readFileSync(moduleFile, 'utf8'), MODULE)
    assert.deepEqual(recordsLeft(), [])
})

test('what one run is called: green, red, a hang, one in which no test passed, one that reported nothing', () => {
    const TAP = (pass, fail, ...rest) => ['TAP version 13', ...rest, `# tests ${pass + fail}`, '# suites 0', `# pass ${pass}`, `# fail ${fail}`, ''].join('\n')
    assert.deepEqual(judge({ status: 0, stdout: TAP(2, 0) }), { status: 'green', failed: [], code: undefined, said: undefined, skipped: NaN, todo: NaN })
    assert.equal(judge({ status: 0, stdout: TAP(0, 0) }).status, 'empty', 'ended with 0, reported, and nothing passed')
    assert.equal(judge({ status: 0, stdout: 'no summary at all' }).status, 'silent', 'ended with 0, and reported nothing')
    // The last count wins, as with the gate: a test may print a line of the same shape.
    assert.equal(judge({ status: 0, stdout: ['# pass 1', TAP(2, 0)].join('\n') }).status, 'green')
    assert.equal(judge({ status: 0, stdout: [TAP(2, 0), '# pass 0'].join('\n') }).status, 'empty')
    assert.equal(judge({ status: 0, stdout: TAP(1, 0, '# skipped 1', '# todo 2') }).skipped, 1)
    assert.equal(judge({ status: 0, stdout: TAP(1, 0, '# skipped 1', '# todo 2') }).todo, 2)
    assert.equal(judge({ status: 1, stdout: TAP(1, 1, 'not ok 1 - add adds') }).status, 'red')
    assert.equal(judge({ status: null, stdout: '' }).status, 'red', 'a crash')
    assert.equal(judge({ status: null, stdout: '', error: { code: 'ENOBUFS' } }).code, 'ENOBUFS', 'the error of the launch is kept')
    assert.equal(judge({ status: 1, stdout: '', stderr: 'Error: cannot load the test', error: { code: 'ENOBUFS' } }).said, 'Error: cannot load the test')
    assert.equal(judge({ status: null, stdout: '', error: { code: 'ETIMEDOUT' } }).status, 'hang')
    assert.deepEqual(judge({ status: 1, stdout: TAP(1, 1, 'not ok 1 - add adds', '    not ok 1 - inner', 'not ok 2 - outer # SKIP') }).failed, ['add adds', 'inner', 'outer'])
    // The spec reporter's lines are read as well.
    const SPEC = ['✖ add adds (1.2ms)', '✖ failing tests:', 'ℹ tests 2', 'ℹ pass 1', 'ℹ fail 1', ''].join('\n')
    assert.equal(judge({ status: 1, stdout: SPEC }).status, 'red')
    assert.deepEqual(judge({ status: 1, stdout: SPEC }).failed, ['add adds'])
    assert.equal(judge({ status: 0, stdout: SPEC.replace('ℹ fail 1', 'ℹ fail 0') }).status, 'green')
})

test('a record is named by the first sixteen signs of sha256 of the file\'s path — its real path while the file exists; an anchor is counted as it is written', () => {
    const name = text => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)
    assert.equal(recordOf('C:/temp/q/a.js'), path.join(os.tmpdir(), 'qwen2api-mutate', name('C:/temp/q/a.js')), 'a path that is no file\'s is taken as named')
    assert.equal(recordOf(moduleFile), path.join(os.tmpdir(), 'qwen2api-mutate', name(fs.realpathSync.native(moduleFile))))
    assert.equal(anchorCount(tree, 'src/calc.js', 'a + b'), 1)
    assert.equal(anchorCount(tree, path.join(tree, 'src', 'calc.js'), 'a + b'), 1, 'an absolute path is the same file')
    assert.equal(anchorCount(tree, 'src/calc.js', '=>'), 2)
    assert.equal(anchorCount(tree, 'src/calc.js', 'nowhere'), 0)
    assert.equal(anchorCount(tree, 'src/gone.js', 'a + b'), 'cannot be read (ENOENT)')
})
