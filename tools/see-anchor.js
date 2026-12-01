// For one mutant of the spec: how many times its anchor occurs in the tree's file, and what the file looks like after
// the replacement around the anchor (the lines before and after).
// Repository tool since Qwen2API-jjw (2026-12-01): taken from the volatile C:\temp\rollout-27f\ of the development
// machine, where one session's «gone» mutant turned out to be an anchor met once — but not in its place. The count
// alone does not say where an anchor landed; this does.
// usage: node see-anchor.js <tree> <spec> <id>
const fs = require('fs')
const path = require('path')
const [tree, specFile, id] = process.argv.slice(2)
const spec = require(path.resolve(specFile))
const mutant = spec.find(m => m.id === id)
if (!mutant) { process.stdout.write(`no mutant ${id}\n`); process.exit(1) }
const text = fs.readFileSync(path.join(tree, mutant.file), 'utf8')
const count = text.split(mutant.find).length - 1
process.stdout.write(`${id}: anchor met ${count} time(s) in ${mutant.file}\n`)
if (count === 1) {
    const at = text.indexOf(mutant.find)
    const line = text.slice(0, at).split('\n').length
    process.stdout.write(`at line ${line}; the anchor as it stands in the file:\n${JSON.stringify(mutant.find)}\n`)
    const after = text.slice(0, at) + mutant.replace + text.slice(at + mutant.find.length)
    const from = Math.max(0, line - 4)
    after.split('\n').slice(from, from + 10).forEach((l, i) => process.stdout.write(`${from + i + 1}: ${l}\n`))
}
