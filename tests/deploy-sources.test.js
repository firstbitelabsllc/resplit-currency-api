const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.join(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter(file => file && fs.existsSync(path.join(root, file)))
const missing = files => files.filter(file => !fs.existsSync(path.join(root, file)))

test('deploy configs only name Dockerfiles that exist', () => {
  const configs = tracked.filter(file => /^(\.github\/workflows\/.+|cloudbuild)\.ya?ml$/.test(file))
  const named = configs.flatMap(file => read(file).match(/\bDockerfile\.[\w-]+/g) ?? [])
  assert.ok(named.length > 0)
  assert.deepEqual(missing(named), [])
})

test('Dockerfiles only copy sources that exist', () => {
  const dockerfiles = tracked.filter(file => /(^|\/)Dockerfile(\.[\w-]+)?$/.test(file))
  const sources = dockerfiles.flatMap(file => [...read(file).matchAll(/^COPY (?!--from)(.+)$/gm)]
    .flatMap(([, args]) => args.split(/\s+/).filter(arg => !arg.startsWith('--')).slice(0, -1)))
  assert.ok(sources.length > 0)
  assert.deepEqual(missing(sources), [])
})
