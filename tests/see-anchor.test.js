// see-anchor.js (Qwen2API-jjw): before a mutation run, where an anchor landed is seen — the line
// it met, and the file as the replacement leaves it. The tool is run here as a command, on a tree
// and a spec made for it.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const seeAnchor = path.join(__dirname, '..', 'tools', 'see-anchor.js')

test('see-anchor prints where an anchor landed and the file as the replacement leaves it, and says a mutant it does not know', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-see-anchor-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'src', 'mod.js'), [
        "'use strict'",
        'const one = (a) => a + 1',
        'const two = (a) => a + 2',
        ''
    ].join('\n'))
    const spec = path.join(dir, 'spec.js')
    fs.writeFileSync(spec, `module.exports = [
    { id: 'U1 one adds one', file: 'src/mod.js', find: 'const one = (a) => a + 1', replace: 'const one = (a, b) => a + b + 1', tests: [] }
]
`)
    const run = args => spawnSync(process.execPath, [seeAnchor, dir, spec, ...args], { encoding: 'utf8' })

    const seen = run(['U1 one adds one'])
    assert.equal(seen.status, 0, seen.stderr)
    assert.match(seen.stdout, /U1 one adds one: anchor met 1 time\(s\) in src\/mod\.js/)
    assert.match(seen.stdout, /at line 2/)
    assert.match(seen.stdout, /2: const one = \(a, b\) => a \+ b \+ 1/, 'the replacement is shown in place')

    // An id that is not one of the spec's: said, and not with the code of a seen anchor.
    const none = run(['no such mutant'])
    assert.equal(none.status, 1)
    assert.match(none.stdout, /no mutant no such mutant/)
})
