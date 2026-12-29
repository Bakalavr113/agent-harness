import { evasion } from './evasion.mjs'
import { legitimate } from './legitimate.mjs'
import { lifecycle } from './lifecycle.mjs'

export const scenarios = [...evasion, ...lifecycle, ...legitimate]
