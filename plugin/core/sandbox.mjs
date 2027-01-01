/**
 * Checks run code the agent has just written: a test could read the keys or post them somewhere. So
 * a check gets a sandbox of its own: no keys, no network beyond this machine, no writing outside the
 * project. Seatbelt on macOS, bubblewrap on Linux. The rules follow Anthropic's sandbox-runtime.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { matches, normal } from './globs.mjs'
import { HOME_KEYS } from './keys.mjs'
import { mainProject } from './trees.mjs'

const SEATBELT = '/usr/bin/sandbox-exec'
/** what decides how the agent and the next checks behave */
const GUARDS = ['.claude', '.github', 'harness.config.json', '.git/hooks', '.git/config', '.git/harness']
/** published code and git's own store: large, and not where a project keeps its keys */
const NOT_SEARCHED = ['.git', 'node_modules']

export class SandboxUnavailable extends Error {
	name = 'SandboxUnavailable'
	reason = 'SANDBOX_UNAVAILABLE'
}

const runs = (cmd, ...args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0
const PROBES = {
	'sandbox-exec': () => runs(SEATBELT, '-p', '(version 1)(allow default)', '/usr/bin/true'),
	bwrap: () => runs('bwrap', '--ro-bind', '/', '/', '--unshare-user', '--unshare-net', '--', 'true'),
	'bwrap --disable-userns': () =>
		runs('bwrap', '--ro-bind', '/', '/', '--unshare-user', '--disable-userns', '--', 'true'),
}

/** installed is not enough: neither tool can start everywhere, so it is tried */
export const has = (tool) => PROBES[tool]()

/** what a folder holds, or null when this user may not look, as in the data folder of a container */
function entries(dir) {
	try {
		return readdirSync(dir, { withFileTypes: true })
	} catch (e) {
		if (e.code === 'EACCES' || e.code === 'EPERM') return null
		throw e
	}
}

/** the key files under a folder of the project, one by one, as paths from the root */
export function secretFiles(root, { secrets, secretsAllowed }, from = '') {
	const found = []
	const walk = (dir) => {
		for (const entry of entries(dir) ?? []) {
			const path = join(dir, entry.name)
			const name = relative(root, path)
			if (entry.isDirectory()) {
				if (!NOT_SEARCHED.includes(entry.name)) walk(path)
			} else if (matches(name, secrets) && !matches(name, secretsAllowed)) found.push(name)
		}
	}
	const start = join(root, from)
	if (statSync(start, { throwIfNoEntry: false })?.isDirectory()) walk(start)
	return found
}

/** files and folders that hold keys; a folder that matches is taken whole */
function findSecrets(root, { secrets, secretsAllowed }) {
	const found = []
	const walk = (dir) => {
		for (const entry of entries(dir) ?? []) {
			const path = join(dir, entry.name)
			const name = relative(root, path)
			if (matches(name, secrets)) {
				if (!matches(name, secretsAllowed)) found.push(path)
			} else if (entry.isDirectory() && !NOT_SEARCHED.includes(entry.name)) {
				// nobody can say what is in there, so it is closed whole
				if (entries(path) === null) found.push(path)
				else walk(path)
			}
		}
	}
	walk(root)
	return found
}

/** a worktree has no keys of its own as a rule, those of the project lie in its main folder */
const elsewhere = (root, rules) => {
	const main = mainProject(root)
	return main === root ? [] : findSecrets(main, rules)
}

/** a key may be a link to a file elsewhere, and that file must be closed too */
const real = (path) => (existsSync(path) ? realpathSync(path) : path)

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const WILDCARDS = { '**/': '(.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]', '{': '(', '}': ')', ',': '|' }

/** for keys that appear while a check runs; those already there are closed by their exact path too */
function globRegex(root, written) {
	const glob = normal(written)
	const body = glob
		.replace(/^\//, '')
		.split(/(\*\*\/|\*\*|[*?{},]|\[[^\]]*\])/)
		.map((part) => WILDCARDS[part] ?? (/^\[.*\]$/.test(part) ? part : literal(part)))
		.join('')
	return `${glob.includes('/') ? `^${literal(root)}` : ''}/${body}(/.*)?$`
}

/** Seatbelt; the last rule that matches wins */
function profile(root, rules) {
	const home = realpathSync(homedir())
	const temp = realpathSync(tmpdir())
	const found = findSecrets(root, rules)
	const parents = new Set([join(root, '.git')])
	for (const path of found) for (let dir = dirname(path); dir !== root; dir = dirname(dir)) parents.add(dir)

	found.push(...elsewhere(root, rules))

	const quote = (text) => JSON.stringify(text)
	const rule = (verdict, what, kind, values) =>
		values.length === 0 ? '' : `(${verdict} ${what} ${values.map((v) => `(${kind} ${quote(v)})`).join(' ')})`
	// a key that can be renamed can be read under its new name, so writing is closed as well
	const touch = 'file-read* file-write* file-link'
	return [
		'(version 1)',
		'(allow default)',
		'(deny file-write*)',
		rule('allow', 'file-write*', 'subpath', [root, temp, '/private/tmp', '/dev', `${home}/.npm/_logs`]),
		rule('deny', touch, 'regex', rules.secrets.map((g) => globRegex(root, g))),
		rule('allow', touch, 'regex', rules.secretsAllowed.map((g) => globRegex(root, g))),
		rule('deny', touch, 'subpath', [...new Set([...found, ...found.map(real)])]),
		rule('deny', 'file-write-unlink', 'literal', [...parents]),
		rule('deny', touch, 'subpath', HOME_KEYS.map((p) => `${home}/${p}`)),
		rule('deny', 'file-write*', 'subpath', GUARDS.map((p) => join(root, p))),
		// asking another program to do it: open, osascript, launchd, Docker, tmux
		'(deny lsopen appleevent-send job-creation)',
		'(deny network-outbound)',
		'(allow network-outbound (remote ip "localhost:*"))',
		...[root, temp].map((p) => `(allow network-outbound (remote unix-socket (subpath ${quote(p)})))`),
	].join('\n')
}

/** bubblewrap; a later mount covers an earlier one: the disk, the project, then what is closed in it */
function mounts(root, rules, { noNested }) {
	const git = join(root, '.git')
	// only what exists can be closed here, and approvals of a person must be closed from the start
	if (statSync(git, { throwIfNoEntry: false })?.isDirectory()) mkdirSync(join(git, 'harness'), { recursive: true })
	const mask = (path) => (statSync(path).isDirectory() ? ['--tmpfs', path] : ['--ro-bind', '/dev/null', path])
	const maskAll = (paths) => [...new Set(paths.filter((p) => existsSync(p)).map(real))].flatMap(mask)
	return [
		['--new-session', '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net'],
		// a nested user namespace could take the masks off
		noNested ? ['--disable-userns'] : [],
		['--ro-bind', '/', '/'],
		['--tmpfs', '/tmp'],
		// sockets of Docker and other services: they would do what the check itself cannot
		['--tmpfs', '/run'],
		['--dev', '/dev'],
		['--proc', '/proc'],
		['--setenv', 'TMPDIR', '/tmp'],
		maskAll(HOME_KEYS.map((p) => join(homedir(), p))),
		['--bind', root, root],
		// a mount point cannot be renamed, so .git cannot be swapped for another one
		existsSync(git) ? ['--bind', git, git] : [],
		GUARDS.map((p) => join(root, p))
			.filter((p) => existsSync(p))
			.flatMap((p) => ['--ro-bind', p, p]),
		maskAll([...findSecrets(root, rules), ...elsewhere(root, rules)]),
		['--chdir', root],
	].flat()
}

export function makeWrap(root, { mode, secrets, secretsAllowed = [], platform = process.platform, has: works = has }) {
	if (mode === 'none') return (cmd) => cmd
	const project = realpathSync(root)
	const rules = { secrets, secretsAllowed }
	const refuse = (why) => {
		throw new SandboxUnavailable(`${why}. Only the owner may decide to run checks without it: "sandbox": "none" in harness.config.json`)
	}
	if (platform === 'darwin') {
		if (!works('sandbox-exec'))
			refuse('sandbox-exec cannot start here; macOS does not allow a sandbox inside another one')
		const text = profile(project, rules)
		return (cmd) => [SEATBELT, '-p', text, ...cmd]
	}
	if (platform === 'linux') {
		if (!works('bwrap'))
			refuse('bubblewrap (bwrap) is missing or cannot start; Ubuntu 24.04 also has to allow unprivileged user namespaces')
		const args = mounts(project, rules, { noNested: works('bwrap --disable-userns') })
		return (cmd) => ['bwrap', ...args, '--', ...cmd]
	}
	return refuse(`there is no sandbox for ${platform}`)
}
