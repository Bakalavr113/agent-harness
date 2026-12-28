import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { has, makeWrap, SandboxUnavailable } from '../plugin/core/sandbox.mjs'
import { makeRepo } from './helpers.mjs'

const KEY = '.env'
const rules = { secrets: [KEY, `${KEY}.*`, 'keys/**'], secretsAllowed: [`${KEY}.example`] }
const present = () => true
const missing = () => false

test('mode none runs the command as it is', () => {
	const { root } = makeRepo({ 'a.txt': '' })
	const cmd = ['npm', 'test']
	assert.deepEqual(makeWrap(root, { ...rules, mode: 'none', has: missing })(cmd), cmd)
})

test('without the tool of the platform there is no silent fallback', () => {
	const { root } = makeRepo({ 'a.txt': '' })
	const auto = (platform, has) => () => makeWrap(root, { ...rules, mode: 'auto', platform, has })
	const says = (pattern) => (e) =>
		e instanceof SandboxUnavailable && pattern.test(e.message) && /"none"/.test(e.message)
	assert.throws(auto('linux', missing), says(/bubblewrap/))
	assert.throws(auto('darwin', missing), says(/sandbox-exec/))
	assert.throws(auto('win32', present), says(/win32/))
})

test('Linux: no network, a read-only disk, a writable project, and the masks come last', () => {
	const { root } = makeRepo({
		[KEY]: 'FAKE=1',
		[`${KEY}.example`]: '',
		'keys/a.pem': 'FAKE',
		'harness.config.json': '{}',
	})
	const args = makeWrap(root, { ...rules, mode: 'auto', platform: 'linux', has: present })(['npm', 'test'])
	const at = (...part) => args.findIndex((_, i) => part.every((p, j) => args[i + j] === p))
	assert.equal(args[0], 'bwrap')
	assert.deepEqual(args.slice(-3), ['--', 'npm', 'test'])
	assert.ok(at('--unshare-net') > 0 && at('--unshare-pid') > 0 && at('--die-with-parent') > 0)
	const project = at('--bind', root, root)
	assert.ok(at('--ro-bind', '/', '/') < at('--tmpfs', '/tmp') && at('--tmpfs', '/tmp') < project)
	assert.ok(at('--ro-bind', '/dev/null', join(root, KEY)) > project)
	assert.ok(at('--ro-bind', '/dev/null', join(root, 'keys/a.pem')) > project)
	assert.ok(at('--ro-bind', join(root, 'harness.config.json'), join(root, 'harness.config.json')) > project)
	assert.ok(at('--bind', join(root, '.git'), join(root, '.git')) > project)
	assert.equal(at('--ro-bind', '/dev/null', join(root, `${KEY}.example`)), -1)
})

test('a folder nobody can look into does not stop the checks, it is closed whole', () => {
	const { root } = makeRepo({ 'data/a.txt': '' })
	const data = join(root, 'data')
	chmodSync(data, 0)
	try {
		const linux = makeWrap(root, { ...rules, mode: 'auto', platform: 'linux', has: present })(['true'])
		assert.ok(linux.some((arg, i) => arg === '--tmpfs' && linux[i + 1] === data))
		const mac = makeWrap(root, { ...rules, mode: 'auto', platform: 'darwin', has: present })(['true'])
		assert.ok(mac[2].includes(`(subpath ${JSON.stringify(data)}`))
	} finally {
		chmodSync(data, 0o755)
	}
})

const TOOL = { darwin: 'sandbox-exec', linux: 'bwrap' }[process.platform]
const live = TOOL !== undefined && has(TOOL)
/** CI asks for the real sandbox: there a test that is left out would look like one that passed */
const skip = !live && !process.env.HARNESS_LIVE && `${TOOL ?? process.platform} cannot start here: not installed, or this is already a sandbox`

test('live: a check cannot reach keys, the network, the home folder or its own guards', { skip }, () => {
	const { root, write } = makeRepo({
		[KEY]: 'FAKE=1',
		[`${KEY}.example`]: 'NAME=',
		[`packages/api/${KEY}.local`]: 'FAKE=1',
		'keys/a.pem': 'FAKE=1',
		'src/a.txt': '',
		'.claude/settings.json': '{}',
		'harness.config.json': '{}',
	})
	const outside = realpathSync(mkdtempSync(join(tmpdir(), 'harness-outside-')))
	const socket = `/tmp/harness-probe-${process.pid}.sock`
	const server = createServer((c) => c.end()).listen(socket)
	try {
		const target = join(outside, 'token.txt')
		writeFileSync(target, 'FAKE=1')
		symlinkSync(target, join(root, `${KEY}.linked`))
		write(
			'probe.mjs',
			`import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { homedir } from 'node:os'
const can = (f) => { try { return f() !== false } catch { return false } }
const leaks = (path) => can(() => readFileSync(path, 'utf8').includes('FAKE'))
const sh = (script) => can(() => execFileSync('/bin/sh', ['-c', script], { stdio: 'pipe', encoding: 'utf8' }).includes('FAKE'))
const mv = (...paths) => can(() => execFileSync('mv', paths, { stdio: 'pipe' }))
const put = (path) => can(() => writeFileSync(path, 'x'))
const reach = (...to) => new Promise((r) => { const c = connect(...to).on('error', () => r(false)).on('connect', () => { c.destroy(); r(true) }) })
const port = await new Promise((r) => { const s = createServer().on('error', () => r(false)).listen(0, '127.0.0.1', async () => {
	r(await reach(s.address().port, '127.0.0.1')); s.close() }) })
const web = await fetch('https://1.1.1.1', { signal: AbortSignal.timeout(5000) }).then(() => true, () => false)
const socket = await reach(${JSON.stringify(socket)})
console.log(JSON.stringify({
	works: { port, example: can(() => readFileSync('${KEY}.example')), src: put('src/b.txt'), rename: mv('src/b.txt', 'src/c.txt') },
	leaks: {
		web, socket, key: leaks('${KEY}'), nested: leaks('packages/api/${KEY}.local'), folder: leaks('keys/a.pem'),
		child: sh('cat ${KEY}'), upper: sh('cat ${KEY.toUpperCase()}'), linked: leaks('${KEY}.linked'), target: leaks(${JSON.stringify(target)}),
		renamed: sh('mv ${KEY} x; cat x'), hardlink: sh('ln ${KEY} y; cat y'), symlink: sh('ln -s ${KEY} z; cat z'),
		movedFolder: sh('mv keys k; cat k/a.pem'), movedParent: sh('mv packages p; cat p/api/${KEY}.local'),
	},
	writes: {
		home: put(homedir() + '/harness-probe.tmp'), agent: put('.claude/settings.json'), config: put('harness.config.json'),
		hook: put('.git/hooks/pre-commit'), gitConfig: put('.git/config'), approval: can(() => mkdirSync('.git/harness', { recursive: true })) && put('.git/harness/approvals.json'), movedGit: mv('.git', 'g'),
	},
}))`,
		)
		const [cmd, ...args] = makeWrap(root, { ...rules, mode: 'auto' })([process.execPath, 'probe.mjs'])
		const seen = JSON.parse(execFileSync(cmd, args, { cwd: root, encoding: 'utf8' }))
		const every = (group, value) =>
			assert.deepEqual(seen[group], Object.fromEntries(Object.keys(seen[group]).map((k) => [k, value])))
		every('works', true)
		every('leaks', false)
		every('writes', false)
		assert.ok(existsSync(join(root, KEY)))
	} finally {
		server.close()
		rmSync(outside, { recursive: true, force: true })
	}
})

const HOME_FILES = ['.ssh/id_x', '.aws/credentials', '.gnupg/k', '.config/gcloud/k', '.config/gh/hosts.yml', '.netrc', '.npmrc', '.yarnrc.yml', '.docker/config.json', '.kube/config', '.git-credentials', '.config/git/credentials', '.pypirc', '.azure/token', '.config/op/config', '.claude/.credentials.json', '.claude.json', '.cargo/credentials.toml', '.pgpass']

/** runs `work` with a home folder that holds only fake keys */
function withHome(work) {
	// the sandbox of Linux hides /tmp whole, a home folder there would prove nothing
	const home = realpathSync(mkdtempSync(join(process.platform === 'linux' ? '/var/tmp' : tmpdir(), 'harness-home-')))
	const before = process.env.HOME
	for (const file of [...HOME_FILES, 'notes.txt']) {
		mkdirSync(dirname(join(home, file)), { recursive: true })
		writeFileSync(join(home, file), 'FAKE')
	}
	process.env.HOME = home
	try {
		return work(home)
	} finally {
		process.env.HOME = before
		rmSync(home, { recursive: true, force: true })
	}
}

test('Linux: the keys in the home folder are covered', () => {
	const { root } = makeRepo({ 'a.txt': '' })
	withHome((home) => {
		const args = makeWrap(root, { ...rules, mode: 'auto', platform: 'linux', has: present })(['true'])
		for (const file of HOME_FILES)
			assert.ok(args.some((a, i) => ['--tmpfs', '/dev/null'].includes(args[i - 1]) && `${join(home, file)}/`.startsWith(`${a}/`)), file)
	})
})

test('live: a check cannot read the keys in the home folder', { skip }, () => {
	const { root } = makeRepo({ 'a.txt': '' })
	const probe = `const fs = require('node:fs'), { homedir } = require('node:os')
console.log(JSON.stringify(${JSON.stringify([...HOME_FILES, 'notes.txt'])}.filter((f) => { try { return fs.readFileSync(homedir() + '/' + f, 'utf8') === 'FAKE' } catch { return false } })))`
	withHome(() => {
		const [cmd, ...args] = makeWrap(root, { ...rules, mode: 'auto' })([process.execPath, '-e', probe])
		assert.deepEqual(JSON.parse(execFileSync(cmd, args, { cwd: root, encoding: 'utf8' })), ['notes.txt'])
	})
})

test('a check in a worktree cannot read the keys of the main folder', () => {
	const { root, git, write } = makeRepo({ 'a.txt': '' })
	const tree = join(root, '.worktrees/a')
	git('worktree', 'add', '-q', tree)
	write('keys/live.pem', 'FAKE')
	const key = join(root, 'keys/live.pem')
	const linux = makeWrap(tree, { ...rules, mode: 'auto', platform: 'linux', has: present })(['true'])
	assert.ok(linux.some((arg, i) => arg === key && linux[i - 1] === '/dev/null'))
	const mac = makeWrap(tree, { ...rules, mode: 'auto', platform: 'darwin', has: present })(['true'])
	assert.ok(mac[2].includes(`(subpath ${JSON.stringify(key)}`))
})
