import { z } from 'zod'
import { request } from './agent.ts'

const kinds = z.record(z.string().min(1), z.string().min(1)).refine(kinds => Object.keys(kinds).length > 0, 'add at least one')
/** A decision model says which messages wake an agent when nobody tagged it. */
export const decideConfig = z.strictObject({
  url: z.url().default('https://openrouter.ai/api/v1/decisions'),
  model: z.string().min(1),
  key: z.string().min(1),
  /** In a bot's own threads, each message is put in a kind. Small kinds work better than asking who a message is for. */
  threads: z.strictObject({
    /** How likely the kinds in `ignore` have to be, together, before a message is left out. */
    sure: z.number().min(0.5).max(1).default(0.7),
    /** Only write down what it would do. */
    dry_run: z.boolean().default(false),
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
  /** In a channel, a message goes to one of the bots with `untagged` there, or to nobody. */
  channels: z.strictObject({
    /** How likely a bot has to be before it gets the message. */
    sure: z.number().min(0.5).max(1).default(0.7),
    dry_run: z.boolean().default(false),
  }).prefault({}),
})
export type Said = { from: string; text: string }

const verdict = z.object({ answers: z.record(z.string(), z.object({ choice: z.string(), probabilities: z.record(z.string(), z.number()) })) })
const percent = (odds: number) => `${Math.round(odds * 100)}%`
/** All bots share one, because only one of them can take a message in a channel. */
export class Decider {
  private readonly picks = new Map<string, Promise<string | undefined>>()
  /** `takers` says what each bot takes without a tag, by channel. */
  constructor(private readonly config: z.infer<typeof decideConfig>, private readonly takers: Record<string, Record<string, string>>) {}
  private async choose(name: string, instructions: string, criteria: Record<string, string>, state: object) {
    const { answers } = verdict.parse(await request(this.config.url, {
      method: 'POST', headers: { authorization: `Bearer ${this.config.key}` }, timeout: 5000,
      body: { model: this.config.model, state, questions: { [name]: { type: 'choice', instructions, criteria } } },
    }))
    if (!answers[name]) throw new Error('the model did not answer')
    return answers[name]
  }
  /** Whether the agent has no use for a message in its thread. */
  async idle(url: string, state: { bot: string; open_question: string | null; earlier: Said[]; new_message: Said }): Promise<boolean> {
    const { ask, send, ignore, sure, dry_run } = this.config.threads
    const { choice, probabilities } = await this.choose('kind', ask, { ...send, ...ignore }, state)
    const odds = Object.keys(ignore).reduce((sum, name) => sum + (probabilities[name] ?? 0), 0)
    console.log(`[${state.bot}] ${dry_run ? 'would ' : ''}${odds >= sure ? 'ignore' : 'send'} ${url}: ${choice}, ${percent(odds)} not for it`)
    return !dry_run && odds >= sure
  }
  /** Nobody has to wait for this when it changes nothing. */
  get watching() { return this.config.threads.dry_run }
  /** Which of the threads about a post a new reply to it belongs to, or none of them. */
  async same(url: string, { bot, post, threads, new_message }: { bot: string; post: string; threads: Said[][]; new_message: Said }): Promise<number | undefined> {
    const names = threads.map((_, index) => `thread_${index + 1}`)
    const { choice, probabilities } = await this.choose('belongs', 'Everyone here replied to `post`. Where does `new_message` belong?', {
      ...Object.fromEntries(names.map(name => [name, `Asks what \`${name}\` already asks, or adds something to it.`])),
      separate: 'Asks for something else, even if it is about the same post.',
    }, { post, ...Object.fromEntries(names.map((name, index) => [name, threads[index]])), new_message })
    const at = (probabilities[choice] ?? 0) >= 0.7 ? names.indexOf(choice) : -1
    console.log(`[${bot}] ${at < 0 ? 'separate thread' : 'same thread'} for ${url}: ${choice}, ${percent(probabilities[choice] ?? 0)}`)
    return at < 0 ? undefined : at
  }
  /** The bot that gets a message without a tag. Every bot in the channel asks, and they all hear the same. */
  pick(channel: string, url: string, read: () => Promise<{ channel: string; earlier: Said[]; message: Said }>): Promise<string | undefined> {
    const known = this.picks.get(url)
    if (known) return known
    const picking = this.taker(this.takers[channel] ?? {}, url, read).catch(error => { console.error(`[decide] could not decide, so nobody gets ${url}: ${error instanceof Error ? error.message : String(error)}`); return undefined })
    this.picks.set(url, picking)
    setTimeout(() => this.picks.delete(url), 600_000).unref()
    return picking
  }
  private async taker(bots: Record<string, string>, url: string, read: () => Promise<object>) {
    const { sure, dry_run } = this.config.channels
    const { choice, probabilities } = await this.choose('who', 'Which bot should take `message`?', { ...bots, nobody: 'People talking to each other, or something none of the others does.' }, await read())
    const odds = probabilities[choice] ?? 0
    const taker = choice in bots && odds >= sure ? choice : undefined
    console.log(`[decide] ${dry_run ? 'would ' : ''}${taker ? `give ${url} to ${taker}` : `leave ${url} to people`}: ${choice}, ${percent(odds)}`)
    return dry_run ? undefined : taker
  }
}
