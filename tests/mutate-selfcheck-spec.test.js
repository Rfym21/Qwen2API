// The mutator's self-check spec, held in the repository since Qwen2API-a85 (2026-12-01): its
// anchors are checked the way `--check` checks them — every one found exactly once in its file —
// so a change of tools/mutate.js that moves an anchor is caught by the gate, and not by a run
// that has already begun.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const spec = require('./mutate-selfcheck-spec.js')

test('the self-check spec is a list of mutants of the mutator, with an id met once and a file of tests each', () => {
    assert.ok(Array.isArray(spec) && spec.length > 0, 'a list of mutants')
    const ids = new Set()
    for (const mutant of spec) {
        assert.equal(typeof mutant.id, 'string', 'an id')
        assert.ok(!ids.has(mutant.id), `the id is met once: ${mutant.id}`)
        ids.add(mutant.id)
        assert.equal(mutant.file, 'tools/mutate.js', 'the mutants are of the mutator')
        assert.equal(typeof mutant.find, 'string', 'an anchor')
        assert.equal(typeof mutant.replace, 'string', 'a replacement')
        assert.ok(Array.isArray(mutant.tests) && mutant.tests.length > 0, 'a file of tests each')
    }
})

test('every anchor of the self-check spec occurs exactly once in tools/mutate.js — as --check would say', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', 'tools', 'mutate.js'), 'utf8')
    const bad = spec.filter(mutant => text.split(mutant.find).length - 1 !== 1)
    assert.deepEqual(bad.map(mutant => mutant.id), [], 'anchors not met exactly once')
})
