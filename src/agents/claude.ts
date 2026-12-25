import { z } from 'zod'
import { called, heading, Refusal, request, said, signed, spaced, turns, type Agent, type Answer, type Ask, type Conversation, type Event, type Incoming } from '../agent.ts'

/** A Claude managed agent. Every thread is a session of its own. Alpha: it follows Anthropic's docs, and `pnpm test:claude` tries it for real. */
export const claudeConfig = z.strictObject({
  /** The agent's id. Sessions always get its latest version. */
  agent: z.string().min(1),
  /** The id of the environment its sessions run in. */
  environment: z.string().min(1),
  key: z.string().min(1),
  /** Vaults with the logins its tools need. */
  vaults: z.array(z.string().min(1)).min(1).optional(),
  /** The id of the key's workspace, for the link to a session. */
  workspace: z.string().min(1).default('default'),
  url: z.url().default('https://api.anthropic.com'),
})

const sessionSchema = z.object({
  id: z.string(), status: z.string(), title: z.string().nullish(), updated_at: z.string().optional(), metadata: z.record(z.string(), z.string()).nullish(),
})
const eventSchema = z.object({
  id: z.string(), type: z.string(), processed_at: z.string().nullish(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).nullish().catch(undefined),
  name: z.string().optional(), input: z.unknown().optional(), evaluated_permission: z.string().nullish(),
  tool_use_id: z.string().optional(), custom_tool_use_id: z.string().optional(), result: z.string().optional(),
  stop_reason: z.object({ type: z.string(), event_ids: z.array(z.string()).optional() }).nullish(),
  error: z.object({ retry_status: z.object({ type: z.string() }).optional() }).nullish(),
})
type Happened = z.infer<typeof eventSchema>
/** Everything that says how a session went. What its tools gave back can be huge, and nobody reads it here. */
const types = ['user.message', 'user.interrupt', 'user.tool_confirmation', 'user.custom_tool_result', 'agent.message', 'agent.tool_use', 'agent.mcp_tool_use', 'agent.custom_tool_use', 'session.status_idle', 'session.error']

const words = z.string().trim().min(1)
/** What a tool of your own has to look like for a person to answer it. */
const formSchema = z.object({ question: words, options: z.array(words).optional() })
const verdicts = ['approve', 'reject']

function happened(event: Happened): Event[] {
  if (event.type === 'user.message') return [{ type: 'heard', waiting: true }]
  if (event.type === 'agent.message') {
    const text = (event.content ?? []).map(part => part.text ?? '').join('').trim()
    return text ? [{ type: 'said', id: event.id, text }] : []
  }
  return /^agent\..*tool_use$/.test(event.type) ? [{ type: 'used', text: spaced(event.name ?? 'a tool') }] : []
}

/** A call that the session waits for: `approve` needs a yes or no, `question` an answer, and any other is for the program that brought the tool. */
type Call = { id: string; kind: 'approve' | 'question' | 'other'; event: Happened }
/** Where a session stands. `calls` is what it still waits for. */
function standing(status: string, events: Happened[]) {
  const last = events.findLastIndex(event => event.type === 'session.status_idle')
  const stop = events[last]?.stop_reason
  const since = events.slice(last + 1)
  const calls = stop?.type !== 'requires_action' ? [] : (stop.event_ids ?? []).flatMap((id): Call[] => {
    const event = events.find(event => event.id === id)
    if (!event || events.some(other => other.custom_tool_use_id === id)) return []
    const verdict = events.find(other => other.tool_use_id === id)?.result
    if (event.evaluated_permission === 'ask' && !verdict) return [{ id, event, kind: 'approve' }]
    // The answer to a call that was allowed, or needed no permission.
    return event.type !== 'agent.custom_tool_use' || verdict === 'deny' ? [] : [{ id, event, kind: formSchema.safeParse(event.input).success ? 'question' : 'other' }]
  })
  const asked = calls.filter(call => call.kind !== 'other')
  // A message or an answer takes a moment to wake it up, and until then it still says idle.
  const waking = last < 0 || since.some(event => event.type.startsWith('user.') && event.type !== 'user.interrupt') || (stop?.type === 'requires_action' && !calls.length)
  const over = status === 'terminated'
  // An error it doesn't try again ends the turn. Whatever was written after it starts a new one.
  const wrong = events.findLastIndex(event => event.type === 'session.error' && event.error?.retry_status?.type !== 'retrying')
  const failed = (wrong >= 0 && !events.slice(wrong).some(event => ['user.message', 'agent.message'].includes(event.type))) || ['retries_exhausted', 'budget_reached'].includes(stop?.type ?? '')
  const busy = !over && !asked.length && (status !== 'idle' || waking || calls.length > 0)
  return { busy, over, failed: failed && !busy, asked, other: calls.find(call => call.kind === 'other') }
}
const question = ({ kind, event }: Call): Ask['questions'][number] => {
  if (kind === 'approve') return { text: called(event.name ?? 'a tool', event.input), options: verdicts }
  const { question, options = [] } = formSchema.parse(event.input)
  return { text: question, options }
}

export class ClaudeAgent implements Agent {
  readonly every = 3_000
  readonly settle = 1_500
  /** Whether a session from elsewhere waited for a person, when it last changed. */
  private readonly checked = new Map<string, { at: string | undefined; waits: boolean }>()
  constructor(private readonly config: z.infer<typeof claudeConfig>, private readonly name: string) {}

  private call(path: string, body?: unknown) {
    return request(`${this.config.url.replace(/\/$/, '')}/v1/sessions${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'x-api-key': this.config.key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'managed-agents-2026-04-01' }, ...(body === undefined ? {} : { body }),
    })
  }
  /** Goes through the pages of a list until `enough` says so. */
  private async list<T>(path: string, query: URLSearchParams, item: z.ZodType<T>, enough: (found: T[]) => boolean = () => false): Promise<T[]> {
    const found: T[] = []
    for (;;) {
      const page = z.object({ data: z.array(item).nullish(), next_page: z.string().nullish() }).parse(await this.call(`${path}?${query}`))
      found.push(...page.data ?? [])
      if (!page.next_page || enough(found)) return found
      query.set('page', page.next_page)
    }
  }
  private sessions(query: Record<string, string>, enough?: (found: z.infer<typeof sessionSchema>[]) => boolean) {
    return this.list('', new URLSearchParams({ agent_id: this.config.agent, limit: '100', ...query }), sessionSchema, enough)
  }
  private async look(id: string) {
    const [session, events] = await Promise.all([
      this.call(`/${id}`).then(found => sessionSchema.parse(found)),
      this.list(`/${id}/events`, new URLSearchParams([['limit', '1000'], ...types.map(type => ['types[]', type])]), eventSchema),
    ])
    // What it hasn't read yet comes last.
    const ordered = [...events.filter(event => event.processed_at), ...events.filter(event => !event.processed_at)]
    return { session, events: ordered, ...standing(session.status, ordered) }
  }
  private tell(id: string, ...events: object[]) { return this.call(`/${id}/events`, { events }) }
  private message(message: Incoming) {
    return { type: 'user.message', content: [{ type: 'text', text: signed(message) }, ...message.images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.type, data: image.base64 } }))] }
  }

  async start(message: Incoming) {
    return sessionSchema.pick({ id: true }).parse(await this.call('', {
      agent: this.config.agent, environment_id: this.config.environment, title: heading(message), metadata: { kaskord: this.name, discord: message.url },
      ...(this.config.vaults ? { vault_ids: this.config.vaults } : {}), initial_events: [this.message(message)],
    })).id
  }
  async send(id: string, message: Incoming) {
    const { asked, over } = await this.look(id)
    if (over) throw new Refusal('this session is over. tag me in the channel to start a new one.')
    if (asked.length) throw new Refusal('i need an answer to the question above first.')
    await this.tell(id, this.message(message))
  }
  async answer(id: string, ask: Ask, { replies: [reply] }: Answer) {
    const call = (await this.look(id)).asked.find(call => call.id === ask.id)
    if (!call || !reply) throw new Refusal('that question was already answered.')
    if (call.kind === 'question') return void await this.tell(id, { type: 'user.custom_tool_result', custom_tool_use_id: call.id, content: [{ type: 'text', text: said(question(call), reply) }] })
    // Typed words say why not.
    const allowed = verdicts[reply.picks[0] ?? -1] === 'approve'
    await this.tell(id, { type: 'user.tool_confirmation', tool_use_id: call.id, result: allowed ? 'allow' : 'deny', ...(!allowed && reply.text ? { deny_message: reply.text } : {}) })
  }
  async stop(id: string) {
    if (!(await this.look(id)).busy) throw new Refusal('there is nothing running.')
    await this.tell(id, { type: 'user.interrupt' })
  }
  /** Sessions can't be searched by what is in their metadata, but one for a message was made around the same time. */
  async find(url: string) {
    const at = Number((BigInt(url.split('/').at(-1)!) >> 22n) + 1_420_070_400_000n)
    const mine = (session: z.infer<typeof sessionSchema>) => session.metadata?.kaskord === this.name && session.metadata.discord === url
    // One that posted by itself is older than its post.
    const query = { 'created_at[gte]': new Date(at - 86_400_000).toISOString(), 'created_at[lte]': new Date(at + 3_600_000).toISOString() }
    return (await this.sessions(query, found => found.some(mine))).find(mine)?.id
  }
  /** Sessions from elsewhere, such as a schedule, that ask for this bot with `kaskord: "<bot name>"` in their metadata. */
  async waiting() {
    const idle = await this.sessions({ 'statuses[]': 'idle', 'created_at[gte]': new Date(Date.now() - 7 * 86_400_000).toISOString() })
    const waits = await Promise.all(idle.filter(({ metadata }) => metadata?.kaskord === this.name && !metadata.discord).map(async ({ id, updated_at }) => {
      const known = this.checked.get(id)
      if (known && updated_at && known.at === updated_at) return known.waits ? [id] : []
      const waits = (await this.look(id)).asked.length > 0
      this.checked.set(id, { at: updated_at, waits })
      return waits ? [id] : []
    }))
    return waits.flat()
  }
  async read(id: string): Promise<Conversation> {
    const { session, events, busy, failed, asked, other } = await this.look(id)
    return {
      title: session.title || 'i have a question', status: busy ? 'working' : asked.length ? 'waiting' : failed ? 'stuck' : 'done',
      page: { label: 'view the session in claude', url: `https://platform.claude.com/workspaces/${this.config.workspace}/agents/sessions/${id}` },
      ...(other ? { step: `waiting for ${spaced(other.event.name ?? 'a tool')}` } : {}),
      ...turns(events.flatMap(happened), { busy, failed }),
      asks: asked.map(call => ({ id: call.id, questions: [question(call)], links: [] })),
    }
  }
}
