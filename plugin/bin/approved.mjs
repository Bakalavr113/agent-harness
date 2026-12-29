#!/usr/bin/env node
/** For CI: the reviews of a pull request on stdin → the files a person accepted, one on a line. */
import { readFileSync } from 'node:fs'
import { approvedFiles } from '../core/reviews.mjs'

const { HEAD_SHA: head, PR_AUTHOR: author } = process.env
if (!head || !author) throw new Error('HEAD_SHA and PR_AUTHOR must be set')
for (const file of approvedFiles(JSON.parse(readFileSync(0, 'utf8')), { head, author })) console.log(file)
