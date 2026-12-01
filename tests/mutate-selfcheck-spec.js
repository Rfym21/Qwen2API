// Self-check of the mutator (Qwen2API-mhz, 30.11.2026): mutants of tools/mutate.js, each judged by
// tests/mutate-runner.test.js. In the repository since Qwen2API-a85 (2026-12-01) — the one spec
// here; the specs of tasks live outside it as before. The volatile original was
// C:\temp\mhz\selfcheck-spec.js; its anchors are held by tests/mutate-selfcheck-spec.test.js.
// usage: node tools/mutate.js <copy of the tree> tests/mutate-selfcheck-spec.js [--only ID] [--check]
// Before the first run: --check (every anchor unique). A catch whose line names the test FILE
// instead of tests means the loading of the test caught the mutant (a broken mutant, as S20 of the
// first run was) — tools/see-anchor.js says where an anchor landed, and one mutant's whole output
// is one run with --only.
const FILE = 'tools/mutate.js'
const TESTS = ['tests/mutate-runner.test.js']
const M = (id, find, replace) => ({ id, file: FILE, find, replace, tests: TESTS })

module.exports = [
    M('S01 the control is skipped',
        `    if (red) return finish(RED_CONTROL, 'STOP: the control is not green — nothing is judged.')`, ''),
    M('S02 the original is not written back from the finally',
        `            fs.writeFileSync(file, original)
            if (!fs.readFileSync(file).equals(original)) return { ok: false, why: 'it does not read back as the original' }`,
        `            if (!fs.readFileSync(file).equals(original)) return { ok: false, why: 'it does not read back as the original' }`),
    M('S03 an anchor found zero times is not escaped',
        '        if (found !== 1) {', '        if (found > 1) {'),
    M('S04 the journal is not written',
        '            record = openJournal(file, tree, mutant.id, original, mutated)', '            record = recordOf(file)'),
    M('S05 a hang counts as survived',
        "        const first = results.find(result => result.status === 'red' || result.status === 'hang' || result.status === 'silent')",
        "        const first = results.find(result => result.status === 'red' || result.status === 'silent')"),
    M('S06 the record is not taken away after the restore',
        `    try {
        removeRecord(record)
    } catch (error) {`,
        `    try {
    } catch (error) {`),
    M('S07 a control in which no test passed counts as green',
        "            if (result.status !== 'green') red = true",
        "            if (result.status === 'red' || result.status === 'hang' || result.status === 'silent') red = true"),
    M('S08 --restore does not write the original',
        `                fs.writeFileSync(file, original)
                say(`, '                say('),
    M('S09 a prefix that fits two mutants takes the first',
        '        if (fits.length > 1) return { error:', '        if (fits.length > 99) return { error:'),
    M('S10 a journal that was found does not stop the run',
        '        if (records.length > 0) {', '        if (records.length > 0 && false) {'),
    M('S11 a file outside the tree is allowed',
        '        if (!sameCase(path.resolve(tree, file)).startsWith(sameCase(root)))', '        if (false)'),
    M('S12 an id given twice is allowed',
        '        if (ids.has(id))', '        if (false)'),
    M('S14 an anchor found two times is applied anyway',
        '        if (found !== 1) {', '        if (found === 0) {'),
    M('S15 a run in which no test passed counts as caught',
        '        if (first) {', '        if (first || empty.length > 0) {'),
    M('S16 the check goes on into a run',
        '        return finish(bad === 0 ? OK : ESCAPED)', '        void 0'),
    M('S18 a hanging control counts as green',
        "            if (result.status !== 'green') red = true",
        "            if (result.status !== 'green' && result.status !== 'hang') red = true"),
    M('S19 an escaped mutant ends the run with 0',
        '    return finish(escaped === 0 ? OK : ESCAPED)', '    return finish(OK)'),
    M('S20 a file that is not restored does not stop the run',
        '            return finish(NOT_RESTORED, `STOP: the original is in ${record}; free the file and run with --restore.`)', '            void 0'),
    M('S21 a mutant that breaks the syntax counts as caught',
        '        if (unparses) {', '        if (false) {'),
    M('S22 the syntax of a mutated file is not looked at',
        '            if (JS.test(mutant.file)) unparses = parses(file)', '            unparses = null'),
    M('S23 a broken mutant does not change the code of the run',
        '    if (broken > 0) return finish(ARGS,', '    if (false) return finish(ARGS,'),
    M('S24 a run that reported nothing is let go',
        "        const first = results.find(result => result.status === 'red' || result.status === 'hang' || result.status === 'silent')",
        "        const first = results.find(result => result.status === 'red' || result.status === 'hang')"),
    M('S25 a record whose run is still going is restored anyway',
        '        if (alive(pid)) {', '        if (false) {'),
    M('S26 a record is named by the path as spelled, not the real one',
        '    try { return fs.realpathSync.native(file) } catch { return file }', '    return file'),
    M('S27 the original is not looked at for its syntax',
        '        if (!JS.test(mutant.file) || unparsed.has(mutant.file)) continue', '        continue'),
    M('S28 a failure of the runner itself ends with the code of an escaped mutant',
        '        process.exit(ARGS)', '        process.exit(ESCAPED)'),
    M('S29 the first summary count wins, not the last',
        "    const count = name => Number([...out.matchAll(new RegExp(`^(?:#|ℹ) ${name} (\\\\d+)\\\\r?$`, 'gm'))].at(-1)?.[1] ?? NaN)",
        "    const count = name => Number([...out.matchAll(new RegExp(`^(?:#|ℹ) ${name} (\\\\d+)\\\\r?$`, 'gm'))][0]?.[1] ?? NaN)"),
    M('S30 an empty pattern is taken for no pattern',
        "(typeof pattern !== 'string' || pattern === '')", "(typeof pattern !== 'string')"),
    M('S31 the pattern is passed to node as an argument of its own',
        '        if (pattern) args.push(`--test-name-pattern=${pattern}`)', "        if (pattern) args.push('--test-name-pattern', pattern)"),
    M('S32 the skipped and todo counts are not told',
        "    const aside = [result.skipped > 0 && `${result.skipped} skipped`, result.todo > 0 && `${result.todo} todo`].filter(Boolean).join(', ')",
        "    const aside = [].filter(Boolean).join(', ')"),
    M('S35 the replacement is read as a replacement string ($& and $1 are expanded)',
        "        const mutated = Buffer.from(original.toString('utf8').replace(mutant.find, () => mutant.replace), 'utf8')",
        "        const mutated = Buffer.from(original.toString('utf8').replace(mutant.find, mutant.replace), 'utf8')")
]
