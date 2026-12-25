import { z } from 'zod'
import { request } from './agent.ts'

const kinds = z.record(z.string().min(1), z.string().min(1)).refine(kinds => Object.keys(kinds).length > 0, 'add at least one')
/** Which messages wake the agent. A decision model puts each one in a kind, and small kinds work better than asking who a message is for. */
export const decideConfig = z.strictObject({
  url: z.url().default('https://openrouter.ai/api/v1/decisions'),
  model: z.string().min(1),
  key: z.string().min(1),
  /** How likely the kinds in `ignore` have to be, together, before a message is left out. */
  sure: z.number().min(0.5).max(1).default(0.7),
  /** Only write down what it would do. */
  dry_run: z.boolean().default(false),
  threads: z.strictObject({
    ask: z.string().min(1).default('What is `new_message`? The bot only needs to wake up for real work.'),
    send: kinds.default({
      answer: 'Gives the information `open_question` asks for. Never when `open_question` is null.',
      work: 'Asks the bot about its work, tells it to do or stop something, or reports a fact about the work.',
    }),
    ignore: kinds.default({
      handover: 'Calls or tags another person, or passes the question on to them, without saying anything about the work itself.',
      chat: "Small talk, a joke, thanks, a reaction, being away. Nothing in the bot's work would change.",
    }),
  }).refine(({ send, ignore }) => !Object.keys(send).some(kind => kind in ignore), 'send and ignore need different names').prefault({}),
})
export type Decide = z.infer<typeof decideConfig>
type Said = { from: string; text: string }

const verdict = z.object({ answers: z.object({ kind: z.object({ choice: z.string(), probabilities: z.record(z.string(), z.number()) }) }) })
/** The kind of a message in a thread, and how likely it is that the agent has no use for it. */
export async function sort({ url, model, key, threads: { ask, send, ignore } }: Decide, state: { bot: string; open_question: string | null; earlier: Said[]; new_message: Said }) {
  const { answers: { kind } } = verdict.parse(await request(url, {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, timeout: 5000,
    body: { model, state, questions: { kind: { type: 'choice', instructions: ask, criteria: { ...send, ...ignore } } } },
  }))
  return { kind: kind.choice, idle: Object.keys(ignore).reduce((sum, name) => sum + (kind.probabilities[name] ?? 0), 0) }
}
