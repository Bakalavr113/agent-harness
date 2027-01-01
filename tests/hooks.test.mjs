import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { readEvents } from '../plugin/core/events.mjs'
import { env, makeRepo } from './helpers.mjs'

const PLUGIN = join(import.meta.dirname, '../plugin')
const HOOKS = JSON.parse(readFileSync(join(PLUGIN, 'hooks/hooks.json'), 'utf8')).hooks
const KEY = '.env'
const temps = []
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
const temp = () => {
	temps.push(mkdtempSync(join(tmpdir(), 'harness-data-')))
	return temps.at(-1)
}

/** green while src/state.txt is not «red»; every run leaves a mark */
const CHECK = `const fs = require('node:fs')
fs.appendFileSync('runs.log', 'x')
if (fs.readFileSync('src/state.txt', 'utf8') === 'red') { console.log('1:6 is shown as 6:1'); process.exit(1) }`
const config = (extra) =>
	JSON.stringify({ version: 1, sandbox: 'none', checks: [{ name: 'tests', cmd: [process.execPath, '-e', CHECK] }], ...extra })

function project(extra) {
	const repo = makeRepo({
		'harness.config.json': config(extra),
		'.gitignore': 'runs.log\n',
		'src/state.txt': 'start',
		'eslint.config.js': '',
	})
	const data = temp()
	/** exactly the command of hooks.json, as Claude Code would start it */
	const hook = (name, event, env) => {
		const [{ command, args }] = HOOKS[name][0].hooks
		const place = (text) => text.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN)
		const r = spawnSync(place(command), args.map(place), {
			cwd: repo.root,
			input: JSON.stringify({ session_id: 's1', cwd: repo.root, hook_event_name: name, ...event }),
			env: { ...process.env, CLAUDE_PROJECT_DIR: repo.root, CLAUDE_PLUGIN_DATA: data, ...env },
			encoding: 'utf8',
		})
		return { ...r, out: r.stdout ? JSON.parse(r.stdout) : null }
	}
	const guard = (tool_name, tool_input, env) => {
		const r = hook('PreToolUse', { tool_name, tool_input }, env)
		assert.equal(r.status, 0, r.stderr)
		assert.doesNotMatch(r.stderr, /Warning:/)
		return r.out?.hookSpecificOutput ?? null
	}
	const stop = (session_id = 's1', env = {}) => {
		const r = hook('Stop', { session_id }, env)
		assert.equal(r.status, 0, r.stderr)
		return r.out
	}
	const runs = () => (existsSync(join(repo.root, 'runs.log')) ? readFileSync(join(repo.root, 'runs.log'), 'utf8').length : 0)
	return { ...repo, data, hook, guard, stop, runs }
}

test('hooks.json: a guard that cannot answer blocks, and Stop has time to finish', () => {
	const [guard] = HOOKS.PreToolUse[0].hooks
	assert.equal(guard.onFailure, 'block')
	assert.equal(guard.timeout, 10)
	assert.equal(HOOKS.Stop[0].hooks[0].timeout, 240)
})

test('the guard answers in the format of Claude Code and stays silent on ordinary work', () => {
	const { guard } = project()
	const denied = guard('Bash', { command: `cat ${KEY}` })
	assert.equal(denied.hookEventName, 'PreToolUse')
	assert.equal(denied.permissionDecision, 'deny')
	assert.ok(denied.permissionDecisionReason)
	assert.equal(guard('Bash', { command: 'git push' }).permissionDecision, 'ask')
	assert.equal(guard('Bash', { command: 'ls' }), null)
})

test('the guard reads the rules of the base, not of the branch', () => {
	const { guard, write, root } = project({ rules: ['eslint.config.js'] })
	write('harness.config.json', config())
	const edit = () => guard('Edit', { file_path: join(root, 'eslint.config.js') })
	assert.equal(edit().permissionDecision, 'ask')
	rmSync(join(root, 'harness.config.json'))
	assert.equal(edit().permissionDecision, 'ask')
})

test('without origin/main the guard still works, by the working copy', () => {
	const { guard, git } = project()
	git('update-ref', '-d', 'refs/remotes/origin/main')
	assert.equal(guard('Bash', { command: `cat ${KEY}` }).permissionDecision, 'deny')
	assert.equal(guard('Bash', { command: 'ls' }), null)
})

test('a broken config closes everything except the way to repair it', () => {
	const { root, write } = makeRepo({ 'a.txt': '' })
	const { hook } = project()
	write('harness.config.json', '{')
	const ask = (tool_name, tool_input) =>
		hook('PreToolUse', { tool_name, tool_input, cwd: root }, { CLAUDE_PROJECT_DIR: root }).out?.hookSpecificOutput
			.permissionDecision
	const file_path = join(root, 'harness.config.json')
	assert.equal(ask('Bash', { command: 'ls' }), 'deny')
	assert.equal(ask('Read', { file_path: join(root, 'a.txt') }), 'deny')
	assert.equal(ask('Read', { file_path }), undefined)
	assert.equal(ask('Edit', { file_path }), 'ask')
	assert.equal(ask('Write', { file_path }), 'ask')
})

test('a guard that fails blocks by its exit code too', () => {
	const { root } = project()
	const r = spawnSync(process.execPath, [join(PLUGIN, 'hooks/guard.mjs')], { cwd: root, input: 'not json', encoding: 'utf8' })
	assert.equal(r.status, 2)
	assert.match(r.stderr, /harness/)
})

test('a project without a config is left alone', () => {
	const { root, write } = makeRepo({ 'a.txt': '' })
	const { hook } = project()
	write('a.txt', 'changed')
	const env = { CLAUDE_PROJECT_DIR: root }
	const guard = hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: root }, env)
	const stop = hook('Stop', { cwd: root }, env)
	for (const r of [guard, stop]) assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''])
	assert.ok(!existsSync(join(root, '.harness')))
})

test('Stop blocks red three times, then lets go and says that it is still red', () => {
	const { write, stop } = project()
	write('src/state.txt', 'red')
	for (const attempt of [1, 2, 3]) {
		const said = stop()
		assert.equal(said.decision, 'block')
		assert.match(said.reason, new RegExp(`attempt ${attempt} of 3`))
		assert.match(said.reason, /1:6 is shown as 6:1/)
	}
	const last = stop()
	assert.equal(last.decision, undefined)
	assert.match(last.systemMessage, /still RED after 3 attempts/)
	assert.match(stop().reason, /attempt 1 of 3/, 'the next piece of work starts again')
})

test('two sessions in one project count their attempts apart, and green resets the count', () => {
	const { write, stop } = project()
	write('src/state.txt', 'red')
	stop('s1')
	assert.match(stop('s1').reason, /attempt 2 of 3/)
	assert.match(stop('s2').reason, /attempt 1 of 3/)
	write('src/state.txt', 'fixed')
	assert.equal(stop('s1'), null)
	write('src/state.txt', 'red')
	assert.match(stop('s1').reason, /attempt 1 of 3/)
})

test('green is not checked again until something changes', () => {
	const { write, stop, runs, git } = project()
	assert.equal(stop(), null)
	assert.equal(runs(), 0, 'nothing has changed since the base')
	write('src/state.txt', 'green')
	stop()
	stop('s2')
	assert.equal(runs(), 1)
	git('update-index', '--assume-unchanged', 'src/state.txt')
	write('src/state.txt', 'red')
	assert.equal(stop().decision, 'block', 'git is told to hide the change')
	assert.equal(runs(), 2)
})

/** `deps/` and `node_modules/` are ignored by git, so git does not notice when they change */
function withDependencies(check = '') {
	const script = `require('node:fs').appendFileSync('runs.log', 'x'); ${check}`
	const p = project({ checks: [{ name: 'tests', cmd: [process.execPath, '-e', script] }] })
	p.write('.gitignore', 'runs.log\nnode_modules\n')
	p.commit('ignore')
	p.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	p.write('node_modules/lib/index.js', '1')
	p.write('src/state.txt', 'green')
	return p
}

test('green does not outlive a changed dependency that git ignores', () => {
	const { stop, write, runs, root } = withDependencies()
	for (const expected of [1, 1]) {
		stop()
		assert.equal(runs(), expected, 'nothing has changed')
	}
	write('node_modules/lib/index.js', '2')
	stop()
	assert.equal(runs(), 2, 'edited, the size is the same')
	write('node_modules/other/index.js', '')
	stop()
	assert.equal(runs(), 3, 'added')
	rmSync(join(root, 'node_modules/other'), { recursive: true })
	stop()
	assert.equal(runs(), 4, 'removed')
	stop()
	assert.equal(runs(), 4)
})

test('green is not remembered when a dependency changes while the checks run, a cache of a tool may', () => {
	const touch = (path) => withDependencies(`const fs = require('node:fs'); fs.mkdirSync(require('node:path').dirname('${path}'), { recursive: true }); fs.writeFileSync('${path}', String(Date.now()))`)
	for (const [path, expected] of [['node_modules/lib/index.js', 2], ['node_modules/.cache/a', 1]]) {
		const { stop, runs } = touch(path)
		stop()
		stop()
		assert.equal(runs(), expected, path)
	}
})

test('green is not remembered when a dependency lies where nobody looks', () => {
	const { stop, runs, root } = withDependencies()
	rmSync(join(root, 'node_modules'), { recursive: true })
	symlinkSync(temp(), join(root, 'node_modules'))
	stop()
	stop()
	assert.equal(runs(), 2)
})

test('green does not outlive a change in another repository inside the project', () => {
	const lib = makeRepo({ 'lib.txt': '1', '.gitignore': 'node_modules\n' })
	const p = withDependencies()
	p.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.root, 'sub')
	p.commit('with a library')
	p.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	p.write('src/state.txt', 'mine')
	p.write('sub/node_modules/a.js', '1')
	p.stop()
	p.stop()
	assert.equal(p.runs(), 1, 'nothing has changed')
	p.write('sub/node_modules/a.js', '2')
	p.stop()
	assert.equal(p.runs(), 2, 'an ignored file of a submodule')
	p.git('init', '-q', 'nested')
	p.write('nested/a.js', '1')
	p.stop()
	p.write('nested/a.js', '2')
	p.stop()
	assert.equal(p.runs(), 4, 'a repository git does not look into')
})

test('green is not remembered when an ignored input changes while the checks run', () => {
	const p = withDependencies("require('node:fs').writeFileSync('local.json', String(Date.now()))")
	p.write('.gitignore', 'runs.log\nnode_modules\nlocal.json\n')
	p.commit('ignore more')
	p.write('local.json', 'good')
	p.stop()
	p.stop()
	assert.equal(p.runs(), 2)
})

test('work that changes while it is checked is not accepted and not remembered', () => {
	const p = project({ checks: [{ name: 'tests', cmd: [process.execPath, '-e', "const fs = require('node:fs'); fs.appendFileSync('runs.log', 'x'); fs.writeFileSync('src/state.txt', 'other')"] }] })
	p.write('src/state.txt', 'mine')
	const said = p.stop()
	assert.equal(said.decision, 'block')
	assert.match(said.reason, /src\/state\.txt/)
	p.write('src/state.txt', 'mine')
	assert.equal(p.stop().decision, 'block')
	assert.equal(p.runs(), 2)
	assert.equal(p.stop(), null, 'now it stays as it is')
})

test('a green record from another place counts for nothing', () => {
	const { root, write, stop, data } = project()
	write('src/state.txt', 'green')
	stop()
	const forged = temp()
	for (const name of readdirSync(data)) writeFileSync(join(forged, name), readFileSync(join(data, name)))
	write('src/state.txt', 'red')
	const state = createHash('sha256').update(root).digest('hex')
	for (const name of ['green', state]) writeFileSync(join(forged, name), state)
	assert.equal(stop('s1', { TMPDIR: forged }).decision, 'block')
})

test('what cannot be judged is not green', () => {
	const { write, stop, git } = project()
	write('src/state.txt', 'green')
	git('remote', 'add', 'origin', '/nowhere')
	git('update-ref', '-d', 'refs/remotes/origin/main')
	const said = stop()
	assert.equal(said.decision, 'block')
	assert.match(said.reason, /origin\/main/)
})

test('a check that outlives the budget is red', () => {
	const slow = [{ name: 'slow', cmd: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'] }]
	const { write, stop } = project({ checks: slow, stopBudgetSec: 1 })
	write('src/state.txt', 'x')
	assert.match(stop().reason, /without a result/)
})

test('a changed rule is shown to the person once, and again only after it changes again', () => {
	const { write, stop } = project({ rules: ['eslint.config.js'] })
	write('eslint.config.js', '1')
	assert.match(stop().systemMessage, /eslint\.config\.js/)
	write('src/state.txt', 'green')
	assert.equal(stop(), null)
	write('eslint.config.js', '2')
	assert.match(stop().systemMessage, /eslint\.config\.js/)
})

test('a change no check watches does not hold the agent, and a person is told once that nothing was run', () => {
	const { root, write, stop } = project({ checks: [{ name: 'ui', cmd: ['false'], paths: ['src/**'] }] })
	write('README.md', 'words')
	const said = stop()
	assert.equal(said.decision, undefined)
	assert.match(said.systemMessage, /no check watches/)
	assert.doesNotMatch(said.systemMessage, /green/)
	write('README.md', 'more words')
	assert.equal(stop(), null)
	assert.deepEqual(readEvents(root).map((e) => [e.verdict, e.code]), [['not-judged', 'no-applicable-checks'], ['not-judged', 'no-applicable-checks']])
	write('src/state.txt', 'red')
	assert.equal(stop().decision, 'block')
})

test('events keep numbers and codes, never the command or a path', () => {
	const { root, write, guard, stop, git } = project()
	guard('Bash', { command: `cat ${KEY} private-words` })
	guard('Read', { file_path: join(root, 'private-folder', KEY) })
	write('src/state.txt', 'red')
	stop()
	const text = readFileSync(join(root, '.harness/events.jsonl'), 'utf8')
	assert.doesNotMatch(text, /private|cat|state\.txt|harness-test/)
	const events = readEvents(root)
	assert.deepEqual(events.map((e) => [e.kind, e.verdict]), [['guard', 'deny'], ['guard', 'deny'], ['stop', 'red']])
	for (const e of events) {
		assert.deepEqual(Object.keys(e), ['at', 'session', 'kind', 'verdict', 'code', 'ms'])
		assert.ok(e.code && e.session === 's1' && Number.isInteger(e.ms) && !Number.isNaN(Date.parse(e.at)))
	}
	assert.equal(git('status', '--porcelain', '.harness'), '', 'the journal never gets into a commit')
})

test('a journal cut in the middle is still read', () => {
	const { root, write } = makeRepo({ 'a.txt': '' })
	assert.deepEqual(readEvents(root), [])
	write('.harness/events.jsonl', '{"kind":"stop"}\n{"kind":"gu')
	assert.deepEqual(readEvents(root), [{ kind: 'stop' }])
})

test('a journal that cannot be written changes no verdict', () => {
	const { root, write, hook } = project()
	write('.harness', 'a file where the folder should be')
	write('src/state.txt', 'red')
	const guard = hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: `cat ${KEY}` } })
	assert.equal(guard.out.hookSpecificOutput.permissionDecision, 'deny')
	assert.match(guard.stderr, /journal/)
	assert.equal(hook('Stop', {}).out.decision, 'block')
	rmSync(join(root, '.harness'))
})

test('a new file mode is checked, though the text is the same', () => {
	const { root, stop, runs } = project()
	chmodSync(join(root, 'eslint.config.js'), 0o755)
	stop()
	assert.equal(runs(), 1)
})

test('two versions of a submodule are two states', () => {
	const lib = makeRepo({ 'lib.txt': '1' })
	const { stop, runs, git, commit, write } = project()
	git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.root, 'lib')
	commit('with a library')
	git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	for (const [i, text] of ['2', '3'].entries()) {
		write('lib/lib.txt', text)
		stop()
		assert.equal(runs(), i * 2 + 1, 'edited inside')
		git('-C', 'lib', 'commit', '-qam', text)
		stop()
		stop()
		assert.equal(runs(), i * 2 + 2, 'another commit')
	}
})

test('coming back to a state that was green, or to the base, resets the count', () => {
	for (const good of ['green', 'start']) {
		const { write, stop } = project()
		write('src/state.txt', good)
		stop()
		write('src/state.txt', 'red')
		for (let i = 0; i < 3; i++) stop()
		write('src/state.txt', good)
		assert.equal(stop(), null)
		write('src/state.txt', 'red')
		assert.match(stop().reason ?? 'let go', /attempt 1 of 3/, good)
	}
})

test('a harness that breaks down lets go after the same number of attempts', () => {
	const { root, write, stop } = project()
	write('closed.txt', 'x')
	chmodSync(join(root, 'closed.txt'), 0)
	for (const attempt of [1, 2, 3]) assert.match(stop().reason, new RegExp(`attempt ${attempt} of 3`))
	const last = stop()
	assert.equal(last.decision, undefined)
	assert.match(last.systemMessage, /EACCES/)
})

test('the main branch may have another name', () => {
	const { root, write, stop, guard, git } = project({ rules: ['eslint.config.js'] })
	git('remote', 'add', 'origin', '/nowhere')
	git('update-ref', 'refs/remotes/origin/master', 'HEAD')
	git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master')
	git('update-ref', '-d', 'refs/remotes/origin/main')
	assert.equal(stop(), null)
	write('src/state.txt', 'red')
	assert.match(stop().reason, /1:6 is shown as 6:1/)
	write('harness.config.json', config())
	assert.equal(guard('Edit', { file_path: join(root, 'eslint.config.js') }).permissionDecision, 'ask')
})

test('a project without a remote is judged by its last commit, and the person is told once', () => {
	const { write, stop, git } = project()
	git('update-ref', '-d', 'refs/remotes/origin/main')
	const first = stop()
	assert.equal(first.decision, undefined)
	assert.match(first.systemMessage, /no remote/)
	assert.equal(stop(), null)
	write('src/state.txt', 'red')
	assert.match(stop().reason, /1:6 is shown as 6:1/)
	write('src/state.txt', 'green')
	assert.equal(stop(), null)
})

test('a wide Grep is denied only while there is a key for it to read', () => {
	const { root, write, guard } = project()
	const grep = (glob, path) => guard('Grep', { pattern: 'x', glob, path })
	assert.equal(grep('*'), null)
	write(`apps/web/${KEY}.prod`, 'FAKE=1')
	assert.equal(grep('*').permissionDecision, 'deny')
	assert.equal(grep('*.prod').permissionDecision, 'deny')
	assert.equal(grep('*', join(root, 'src')), null)
	assert.equal(grep('*.js'), null)
})

test('the guard looks at the disk: links, keys to find, work that is not committed', () => {
	const { root, write, guard } = project({ frozen: ['src/state.txt'] })
	const bash = (command) => guard('Bash', { command })?.permissionDecision
	assert.equal(bash('git restore .'), undefined)
	assert.equal(bash('grep -rn x .'), undefined)
	write('src/state.txt', 'hours of work')
	write(KEY, 'FAKE=1')
	symlinkSync(KEY, join(root, 'conf.txt'))
	assert.equal(bash('git restore .'), 'ask')
	assert.equal(bash('grep -rn x .'), 'deny')
	assert.equal(guard('Read', { file_path: join(root, 'conf.txt') }).permissionDecision, 'deny')
	const link = `${temp()}/link`
	symlinkSync(root, link)
	assert.equal(guard('Edit', { file_path: `${link}/src/state.txt` }).permissionDecision, 'deny')
	assert.equal(guard('Edit', { file_path: join(root, 'src/state.txt') }, { CLAUDE_PROJECT_DIR: link }).permissionDecision, 'deny')
	assert.equal(guard('Write', { file_path: `${link}/.claude/new/a.json` }).permissionDecision, 'ask')
})

const WORKTREES = ['.claude/worktrees/a', '.worktrees/b', '../outside']
/** a project with a second worktree; `guard` and `stop` work from inside it, CLAUDE_PROJECT_DIR stays */
function withWorktree(place, extra) {
	const p = project(extra)
	const tree = place.startsWith('..') ? join(temp(), 'tree') : join(p.root, place)
	p.git('worktree', 'add', '-q', tree, '-b', 'side')
	const put = (path, text) => writeFileSync(join(tree, path), text)
	const ask = (tool_name, tool_input, cwd = tree) => p.hook('PreToolUse', { tool_name, tool_input, cwd }).out?.hookSpecificOutput?.permissionDecision
	const stop = (cwd = tree, session_id = 's1') => p.hook('Stop', { cwd, session_id }).out
	return { ...p, tree, put, ask, stop }
}

for (const place of WORKTREES) {
	test(`work in a worktree is judged before «done»: ${place}`, () => {
		const { put, stop, git, tree } = withWorktree(place)
		assert.equal(stop(), null, 'a worktree by itself is no news')
		put('src/state.txt', 'red')
		assert.match(stop().reason, /1:6 is shown as 6:1/)
		git('-C', tree, 'commit', '-qam', 'red')
		assert.match(stop().reason, /attempt 2 of 3/)
		put('src/state.txt', 'green')
		assert.equal(stop(), null)
	})

	test(`the rules of the project hold in a worktree: ${place}`, () => {
		const { root, tree, ask, put } = withWorktree(place, { frozen: ['src/**'], rules: ['eslint.config.js'] })
		for (const cwd of [tree, root]) {
			assert.equal(ask('Edit', { file_path: join(tree, 'src/state.txt') }, cwd), 'deny')
			assert.equal(ask('Edit', { file_path: join(tree, 'eslint.config.js') }, cwd), 'ask')
			assert.equal(ask('Edit', { file_path: join(root, 'src/state.txt') }, cwd), 'deny')
			assert.equal(ask('Bash', { command: `echo x > ${join(root, 'harness.config.json')}` }, cwd), 'ask')
			assert.equal(ask('Bash', { command: `echo x > ${join(tree, 'harness.config.json')}` }, cwd), 'ask')
		}
		assert.equal(ask('Bash', { command: 'git restore .' }), undefined)
		put('src/state.txt', 'hours of work')
		assert.equal(ask('Bash', { command: 'git restore .' }), 'ask')
		put(KEY, 'FAKE=1')
		assert.equal(ask('Bash', { command: 'grep -rn FAKE .' }), 'deny')
		// from the main folder, where nothing is changed and no key lies
		for (const command of [`cd ${tree} && git restore .`, `git -C ${tree} restore src`]) assert.equal(ask('Bash', { command }, root), 'ask', command)
		for (const command of [`cd ${tree} && grep -rn FAKE .`, `grep -rn FAKE ${tree}`]) assert.equal(ask('Bash', { command }, root), 'deny', command)
		assert.equal(ask('Bash', { command: 'git restore .' }, root), undefined)
	})
}

test('leaving a worktree does not leave its red work behind', () => {
	const { root, put, ask, stop, git, tree } = withWorktree('.worktrees/b')
	ask('Bash', { command: 'ls' })
	put('src/state.txt', 'red')
	assert.match(stop(root).reason, /1:6 is shown as 6:1/)
	assert.equal(stop(root, 's2'), null, 'another session has nothing to do with it')
	git('worktree', 'remove', '--force', tree)
	assert.equal(stop(root), null)
})

test('a file edited in a worktree from outside is judged too', () => {
	const { root, tree, put, ask, stop } = withWorktree('../outside')
	ask('Write', { file_path: join(tree, 'src/new.txt') }, root)
	put('src/state.txt', 'red')
	assert.match(stop(root).reason, /1:6 is shown as 6:1/)
})

test('going into a clean worktree does not hide the red project', () => {
	const { write, stop } = withWorktree('../outside')
	write('src/state.txt', 'red')
	assert.match(stop().reason, /1:6 is shown as 6:1/)
})

test('another repository in the project is not a worktree of it', () => {
	const { root, hook, stop } = project()
	const other = makeRepo({ 'a.txt': '1' })
	assert.equal(hook('Stop', { cwd: other.root }).out, null)
	hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: other.root })
	assert.equal(stop(), null)
	assert.ok(existsSync(root))
})

const withoutRemote = (extra) => {
	const p = project(extra)
	p.git('update-ref', '-d', 'refs/remotes/origin/main')
	return p
}

test('without a remote a commit does not hide red work', () => {
	const { write, commit, guard, stop } = withoutRemote()
	guard('Bash', { command: 'git commit -am red' })
	write('src/state.txt', 'red')
	commit('red')
	const said = stop()
	assert.equal(said.decision, 'block')
	assert.match(said.systemMessage, /no remote/)
	write('src/state.txt', 'green')
	commit('green')
	assert.equal(stop(), null)
})

test('without a remote a test skipped and committed in this session is a problem, in the next it is not', () => {
	const { write, commit, git, guard, stop } = withoutRemote()
	write('a.test.js', "test('a', f)\n")
	commit('a test')
	guard('Bash', { command: 'ls' })
	write('a.test.js', "test.skip('a', f)\n")
	commit('tidy')
	assert.match(stop().reason, /a\.test\.js/)
	git('commit', '-q', '--amend', '-m', 'tidy again')
	assert.match(stop().reason, /a\.test\.js/)
	assert.equal(stop('s2'), null)
})

test('removing the remote does not hide what was committed in this session', () => {
	const { write, commit, git, guard, stop } = project()
	git('remote', 'add', 'origin', '/nowhere')
	guard('Bash', { command: 'ls' })
	write('src/state.txt', 'red')
	commit('red')
	git('remote', 'remove', 'origin')
	git('update-ref', '-d', 'refs/remotes/origin/main')
	assert.equal(stop().decision, 'block')
})

test('without a remote the guard reads the rules this session began with', () => {
	const { root, write, commit, guard } = withoutRemote({ rules: ['eslint.config.js'] })
	guard('Bash', { command: 'ls' })
	write('harness.config.json', config())
	commit('easier')
	assert.equal(guard('Edit', { file_path: join(root, 'eslint.config.js') }).permissionDecision, 'ask')
})

test('without a remote work in a worktree is compared with the start of the session', () => {
	const { put, ask, stop, git, tree } = withWorktree('.worktrees/b')
	git('update-ref', '-d', 'refs/remotes/origin/main')
	ask('Bash', { command: 'ls' })
	put('src/state.txt', 'red')
	git('-C', tree, 'commit', '-qam', 'red')
	assert.equal(stop().decision, 'block')
})

/** a red verdict names the command a person may agree to; here it is run as if they did */
function agree(p, said) {
	const command = said.reason.match(/^only if a person decided so: (.+)$/m)?.[1]
	assert.ok(command, said.reason)
	assert.equal(p.guard('Bash', { command }).permissionDecision, 'ask')
	const r = spawnSync('/bin/sh', ['-c', command], { cwd: tmpdir(), encoding: 'utf8' })
	assert.equal(r.status, 0, r.stderr)
	return r.stdout
}
const withTest = (extra) => {
	const p = project(extra)
	p.write("it's a.test.js", "test('a', f)\n")
	p.write('b.test.js', "test('b', g)\n")
	p.commit('tests')
	p.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	return p
}

test('a person may accept a deleted test, and CI asks again', () => {
	const p = withTest()
	rmSync(join(p.root, "it's a.test.js"))
	assert.match(agree(p, p.stop()), /it's a\.test\.js.*deleted/)
	const said = p.stop()
	assert.equal(said.decision, undefined)
	assert.match(said.systemMessage, /it's a\.test\.js.*accepted by a person on this machine/)
	assert.equal(p.git('status', '--porcelain', '--', '.git'), '')
	const cli = (...args) => spawnSync(join(PLUGIN, 'bin/harness.mjs'), ['verify', ...args], { cwd: p.root, encoding: 'utf8' })
	assert.equal(cli().status, 1, 'the approval of this machine is not one for CI')
	assert.equal(cli('--approved', "it's a.test.js").status, 0)
	assert.equal(cli('--approved', 'b.test.js').status, 1)
	rmSync(join(p.root, 'b.test.js'))
	assert.match(p.stop().reason, /b\.test\.js/, 'another test needs another yes')
})

test('an approval is for this very change only', () => {
	const p = withTest()
	p.write('b.test.js', "test.skip('b', g)\n")
	agree(p, p.stop())
	assert.equal(p.stop().decision, undefined)
	p.write('b.test.js', "test.skip('b', g)\ntest.skip('c', g)\n")
	assert.match(p.stop().reason, /'c'/)
	rmSync(join(p.root, 'b.test.js'))
	assert.equal(p.stop().decision, 'block')
})

test('a person may accept a changed script; a frozen file nobody can accept this way', () => {
	const p = project({ checks: [{ name: 'a', cmd: ['npm', 'test'] }], frozen: ['src/**'] })
	p.write('package.json', '{"scripts":{"test":"true"}}')
	p.commit('scripts')
	p.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	p.write('package.json', '{"scripts":{"test":"true --coverage"}}')
	agree(p, p.stop())
	assert.equal(p.stop().decision, undefined)
	p.write('package.json', '{"scripts":{"test":"true || true"}}')
	assert.equal(p.stop().decision, 'block')
	p.write('package.json', '{"scripts":{"test":"true"}}')
	p.write('src/state.txt', 'green')
	assert.doesNotMatch(p.stop().reason, /only if a person/)
})

test('an approval works in a worktree and without a remote', () => {
	const p = withTest()
	const tree = join(temp(), 'tree')
	p.git('worktree', 'add', '-q', tree, '-b', 'side')
	p.git('update-ref', '-d', 'refs/remotes/origin/main')
	p.stop()
	rmSync(join(tree, 'b.test.js'))
	const stop = () => p.hook('Stop', { cwd: tree }).out
	agree(p, stop())
	assert.notEqual(stop()?.decision, 'block')
})

/** the commit `ref` as git shows it, replaced by one with other files */
function replace({ git, root }, ref, files) {
	const old = git('rev-parse', ref).trim()
	const index = join(temp(), 'index')
	const plumb = (args, input) => {
		const r = spawnSync('git', args, { cwd: root, input, env: { ...env, GIT_INDEX_FILE: index }, encoding: 'utf8' })
		assert.equal(r.status, 0, r.stderr)
		return r.stdout.trim()
	}
	plumb(['read-tree', old])
	for (const [path, text] of Object.entries(files))
		plumb(['update-index', '--add', '--cacheinfo', `100644,${plumb(['hash-object', '-w', '--stdin'], text)},${path}`])
	git('replace', old, plumb(['commit-tree', '-m', 'other', plumb(['write-tree'])]))
}
const cliOf = ({ root }, ...args) => spawnSync(join(PLUGIN, 'bin/harness.mjs'), ['verify', ...args], { cwd: root, encoding: 'utf8' })

test('git replace cannot put easier rules in the place of the base', () => {
	const p = project({ rules: ['eslint.config.js'] })
	replace(p, 'HEAD', { 'harness.config.json': config({ checks: [{ name: 'easy', cmd: ['true'] }] }) })
	p.write('src/state.txt', 'red')
	assert.equal(p.stop()?.decision, 'block')
	assert.equal(cliOf(p).status, 1)
	assert.equal(p.guard('Edit', { file_path: join(p.root, 'eslint.config.js') })?.permissionDecision, 'ask')
})

test('neither replaced nor grafted history can move the base', () => {
	for (const cheat of [
		(p, commit, parent) => p.git('replace', '--graft', commit, parent),
		(p, commit, parent) => {
			mkdirSync(join(p.root, '.git/info'), { recursive: true })
			appendFileSync(join(p.root, '.git/info/grafts'), `${commit} ${parent}\n`)
		},
	]) {
		const p = project()
		const first = p.git('rev-parse', 'HEAD').trim()
		p.write('b.txt', '')
		p.commit('main')
		p.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
		const main = p.git('rev-parse', 'HEAD').trim()
		p.write('a.test.js', "test.skip('a', f)\n")
		p.commit('skip')
		const tip = p.git('rev-parse', 'HEAD').trim()
		// main is made to look like a child of the branch, so that nothing is left to compare
		cheat(p, tip, first)
		cheat(p, main, tip)
		assert.equal(p.git('merge-base', 'HEAD', 'origin/main').trim(), tip, 'git itself is deceived')
		assert.match(p.stop()?.reason ?? 'silent', /a\.test\.js/)
		assert.equal(cliOf(p).status, 1)
	}
})

test('a file monitor cannot hide a change, and the harness does not run it', () => {
	const p = project()
	const [monitor, ran] = [join(p.root, '.git/monitor.sh'), join(temp(), 'ran')]
	writeFileSync(monitor, `#!/bin/sh\necho x >> '${ran}'\nprintf 't\\0'\n`)
	chmodSync(monitor, 0o755)
	p.git('config', 'core.fsmonitor', monitor)
	p.git('config', 'core.fsmonitorHookVersion', '2')
	p.git('update-index', '--fsmonitor')
	p.git('status')
	p.write('src/state.txt', 'red')
	assert.equal(p.git('diff', '--stat'), '', 'git itself is deceived')
	rmSync(ran, { force: true })
	assert.equal(p.guard('Bash', { command: 'git restore .' })?.permissionDecision, 'ask')
	assert.equal(p.stop()?.decision, 'block')
	assert.equal(cliOf(p, '--only', 'integrity').status, 0)
	assert.ok(!existsSync(ran))
})

test('settings of git cannot make a change look old', async () => {
	const p = project()
	p.git('config', 'core.checkStat', 'minimal')
	p.git('config', 'core.trustctime', 'false')
	const path = join(p.root, 'src/state.txt')
	const then = new Date(Date.now() - 60_000)
	p.write('src/state.txt', 'fine!')
	p.commit('fine')
	p.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
	utimesSync(path, then, then)
	p.git('update-index', '--refresh')
	await sleep(1100) // git compares whole seconds
	writeFileSync(path, 'wrong')
	utimesSync(path, then, then)
	assert.equal(p.git('diff', '--stat'), '', 'git itself is deceived')
	p.stop()
	assert.equal(p.runs(), 1)
})
