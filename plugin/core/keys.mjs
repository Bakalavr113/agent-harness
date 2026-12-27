/** Keys that do not belong to the project: files in the home folder and variables of the environment. */
import { homedir } from 'node:os'

/** programs keep the keys of a person here; paths from the home folder, a folder is everything in it */
export const HOME_KEYS = [
	'.ssh',
	'.aws',
	'.gnupg',
	'.azure',
	'.kube',
	'.docker/config.json',
	'.config/gcloud',
	'.config/gh',
	'.config/op',
	'.config/git/credentials',
	'.claude/.credentials.json',
	'.claude.json',
	'.cargo/credentials',
	'.cargo/credentials.toml',
	'.git-credentials',
	'.netrc',
	'.npmrc',
	'.yarnrc.yml',
	'.pypirc',
	'.pgpass',
]
const NOT_KEYS = /^\.ssh\/(config|known_hosts\S*|[^/]*\.pub)$/

export function isHomeKey(path) {
	const home = `${homedir()}/`.toLowerCase()
	const name = path.toLowerCase()
	if (!name.startsWith(home) || NOT_KEYS.test(name.slice(home.length))) return false
	return HOME_KEYS.some((k) => `${name}/`.startsWith(`${home}${k}/`))
}

const KEY_NAME = /TOKEN|SECRET|PASSW(OR)?D|PASSPHRASE|CREDENTIAL|PRIVATE|API_?KEY|(^|_)KEY(_|$)|AUTH(?!OR)|COOKIE|_(DSN|PAT)$/i
/** an address with a password in it */
const KEY_VALUE = /^[a-z][\w+.-]*:\/\/[^\s/@]*:[^\s/@]+@/i

/** the names of the variables that look like keys, without those the project allows */
export const keyVariables = (env, allowed = []) =>
	Object.keys(env).filter((name) => !allowed.includes(name) && (KEY_NAME.test(name) || KEY_VALUE.test(env[name])))
