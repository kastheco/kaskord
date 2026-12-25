import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { Agent } from '../agent.ts'

/** An agent from a file of your own. Every other setting is passed on to it. */
export const customConfig = z.looseObject({ file: z.string().min(1) })
/** What that file exports as its default. */
export type MakeAgent = (settings: Record<string, unknown>, bot: string) => Agent | Promise<Agent>

const functions = ['start', 'send', 'answer', 'stop', 'read', 'find', 'waiting'] as const
const numbers = ['every', 'settle'] as const

export async function customAgent({ file, ...settings }: z.infer<typeof customConfig>, bot: string, folder: string): Promise<Agent> {
  const { default: make } = await import(pathToFileURL(resolve(folder, file)).href).catch(error => { throw new Error(`could not load ${file}: ${error instanceof Error ? error.message : error}`) }) as { default?: MakeAgent }
  if (typeof make !== 'function') throw new Error(`the default export of ${file} has to be a function that returns the agent.`)
  const agent = await make(settings, bot)
  const missing = [...functions.filter(name => typeof agent?.[name] !== 'function'), ...numbers.filter(name => typeof agent?.[name] !== 'number')]
  if (missing.length) throw new Error(`the agent in ${file} is missing: ${missing.join(', ')}`)
  return agent
}
