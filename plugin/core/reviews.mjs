/**
 * What a person accepted in a pull request. GitHub does not let an author approve their own pull
 * request, so an agent that works under the name of the developer cannot say yes to itself. The
 * review has to be for the commit that is judged: a push after it asks again.
 */
const MAY_ACCEPT = ['OWNER', 'MEMBER', 'COLLABORATOR']
const DECIDES = ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']
/** a line of its own: `harness approve src/a.test.ts` */
const LINE = /^\s*harness approve\s+(?:`([^`]+)`|'([^']+)'|(\S.*?))\s*$/

/** `reviews` as the API of GitHub gives them, oldest first → the files that were accepted */
export function approvedFiles(reviews, { head, author }) {
	const last = new Map()
	for (const review of reviews.flat()) {
		const login = review.user?.login?.toLowerCase()
		if (!login || review.user.type !== 'User' || login === author.toLowerCase()) continue
		if (DECIDES.includes(review.state)) last.set(login, review)
	}
	const files = [...last.values()]
		.filter((r) => r.state === 'APPROVED' && r.commit_id === head && MAY_ACCEPT.includes(r.author_association))
		.flatMap((r) => (r.body ?? '').split(/\r?\n/))
		.map((line) => line.match(LINE))
		.filter(Boolean)
		.map(([, ticks, quotes, plain]) => ticks ?? quotes ?? plain)
	return [...new Set(files)]
}
