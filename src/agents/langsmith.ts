import { z } from 'zod'
import { heading, Refusal, request, signed, spaced, turns, type Agent, type Answer, type Ask, type Conversation, type Event, type Incoming, type Question } from '../agent.ts'

/** Any agent on a LangGraph Agent Server: LangSmith managed agents, LangSmith deployments, or your own server. */
export const langsmithConfig = z.strictObject({
  url: z.url(),
  assistant: z.string().min(1).default('agent'),
  /** For agents that identify callers with a LangSmith api key. */
  api_key: z.string().min(1).optional(),
  /** For managed agents with `auth: "backend"`: the value of MDA_INGRESS_SECRET. */
  secret: z.string().min(1).optional(),
})

const interruptSchema = z.object({ id: z.string().nullish(), value: z.unknown() })
const threadSchema = z.object({
  thread_id: z.string(), status: z.enum(['idle', 'busy', 'interrupted', 'error']),
  metadata: z.record(z.string(), z.unknown()).nullish(), values: z.record(z.string(), z.unknown()).nullish(),
  interrupts: z.record(z.string(), z.array(interruptSchema)).nullish(),
})
const messageSchema = z.object({ id: z.string().nullish(), type: z.string().optional(), role: z.string().optional(), content: z.unknown(), tool_calls: z.array(z.object({ name: z.string() })).nullish().catch(undefined) })
const blockSchema = z.object({ type: z.string(), text: z.string().optional(), thinking: z.string().optional(), reasoning: z.string().optional(), summary: z.array(z.object({ text: z.string() })).optional() })
const text = z.string().trim().min(1)
/** What LangChain's human-in-the-loop middleware asks. JavaScript and python spell it differently. */
const reviewSchema = z.union([
  z.object({ actionRequests: z.array(z.unknown()).min(1), reviewConfigs: z.array(z.object({ allowedDecisions: z.array(z.string()) })).catch([]) }).transform(value => ({ actions: value.actionRequests, allowed: value.reviewConfigs.map(config => config.allowedDecisions) })),
  z.object({ action_requests: z.array(z.unknown()).min(1), review_configs: z.array(z.object({ allowed_decisions: z.array(z.string()) })).catch([]) }).transform(value => ({ actions: value.action_requests, allowed: value.review_configs.map(config => config.allowed_decisions) })),
])
const actionSchema = z.object({ name: z.string(), args: z.unknown().optional(), description: z.string().optional() })
const formSchema = z.object({ question: text.optional(), message: text.optional(), options: z.array(text).optional(), choices: z.array(text).optional() })

type Interrupt = z.infer<typeof interruptSchema>
type Thread = z.infer<typeof threadSchema>
type Action = z.infer<typeof actionSchema> & { allowed: string[]; options: string[] }
const actions = (value: unknown): Action[] | undefined => {
  const review = reviewSchema.safeParse(value).data
  const parsed = z.array(actionSchema).safeParse(review?.actions).data
  return parsed?.map((action, index) => {
    const allowed = review!.allowed[index] ?? ['approve', 'reject']
    return { ...action, allowed, options: ['approve', 'reject'].filter(option => allowed.includes(option)) }
  })
}
const show = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2)
/** LangChain's own wording, when an agent doesn't bring a better one. */
const standard = 'Tool execution requires approval'
const listed = (args: unknown) => {
  const entries = args && typeof args === 'object' ? Object.entries(args) : []
  return entries.every(([, value]) => ['string', 'number', 'boolean'].includes(typeof value) && String(value).length <= 200)
    ? entries.map(([name, value]) => `\n- ${name}: ${value}`).join('') : `\n\`\`\`json\n${show(args)}\n\`\`\``
}

function questions(value: unknown): Question[] {
  const requests = actions(value)
  if (requests) return requests.map(action => ({ text: action.description && !action.description.startsWith(standard) ? action.description : `can i use ${action.name}?${listed(action.args)}`, options: action.options }))
  const form = formSchema.safeParse(value).data
  return [{ text: form?.question ?? form?.message ?? show(value), options: form?.options ?? form?.choices ?? [] }]
}

/** The value the paused agent gets back. */
function resume(value: unknown, answer: Answer): unknown {
  const requested = actions(value)
  if (requested) return { decisions: requested.map((action, index) => {
    const reply = answer.replies[index]
    const picked = action.options[reply?.picks[0] ?? -1]
    if (picked) return { type: picked }
    // Typed words say why not. Only when the agent can't be told no do they stand in for the tool's result.
    const type = ['reject', 'respond'].find(option => action.allowed.includes(option))
    if (!type || !reply?.text) throw new Refusal(`pick one of: ${action.options.join(', ')}.`)
    return { type, message: reply.text }
  }) }
  const reply = answer.replies[0]
  return reply?.text ?? questions(value)[0]!.options[reply?.picks[0] ?? -1]
}

const pending = (thread: Thread): Interrupt[] => Object.values(thread.interrupts ?? {}).flat()
const askId = (interrupt: Interrupt, index: number) => interrupt.id ?? `interrupt-${index}`

/** A message in the agent's state, as what happened. Every model brings its reasoning in its own shape. */
function happened(message: z.infer<typeof messageSchema>, index: number): Event[] {
  if (message.type === 'human' || message.role === 'user') return [{ type: 'heard', waiting: true }]
  if (message.type !== 'ai' && message.role !== 'assistant') return []
  const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : z.array(z.unknown()).catch([]).parse(message.content).flatMap(block => blockSchema.safeParse(block).data ?? [])
  const reasoning = blocks.map(block => block.thinking ?? block.reasoning ?? block.summary?.map(part => part.text).join('\n\n') ?? '').join('\n\n').trim()
  const words = blocks.map(block => block.type === 'text' ? block.text ?? '' : '').join('').trim()
  return [
    ...(reasoning ? [{ type: 'thought' as const, text: reasoning }] : []),
    ...(words ? [{ type: 'said' as const, id: message.id ?? `message-${index}`, text: words }] : []),
    ...(message.tool_calls ?? []).map(call => ({ type: 'used' as const, text: spaced(call.name) })),
  ]
}

export class LangsmithAgent implements Agent {
  readonly every = 3_000
  readonly settle = 1_500
  private readonly headers: Record<string, string>
  constructor(private readonly config: z.infer<typeof langsmithConfig>, private readonly name: string) {
    // Every person shares one user id, because managed agents hide a thread from every other user. The message says who wrote it.
    this.headers = { ...(config.api_key ? { 'x-api-key': config.api_key } : {}), ...(config.secret ? { 'x-mda-ingress-secret': config.secret, 'x-mda-user-id': `kaskord:${name}` } : {}) }
  }
  private call(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    return request(`${this.config.url.replace(/\/$/, '')}${path}`, { method, headers: this.headers, ...(body === undefined ? {} : { body }) })
  }
  private async thread(id: string) { return threadSchema.parse(await this.call(`/threads/${id}`)) }
  private run(id: string, message: Incoming) {
    const images = message.images.map(image => ({ type: 'image_url', image_url: { url: `data:${image.type};base64,${image.base64}` } }))
    return this.call(`/threads/${id}/runs`, {
      assistant_id: this.config.assistant, multitask_strategy: 'enqueue', metadata: { discord_user: message.from.id },
      input: { messages: [{ role: 'user', content: images.length ? [{ type: 'text', text: signed(message) }, ...images] : signed(message) }] },
    })
  }

  async start(message: Incoming) {
    const thread = threadSchema.pick({ thread_id: true }).parse(await this.call('/threads', { metadata: { kaskord: this.name, title: heading(message), discord: message.url } }))
    await this.run(thread.thread_id, message)
    return thread.thread_id
  }
  async send(id: string, message: Incoming) {
    // A new message would throw away the question the agent is paused on.
    if (pending(await this.thread(id)).length) throw new Refusal('i need an answer to the question above first.')
    await this.run(id, message)
  }
  async answer(id: string, ask: Ask, answer: Answer) {
    const interrupts = pending(await this.thread(id))
    const index = interrupts.findIndex((interrupt, position) => askId(interrupt, position) === ask.id)
    const interrupt = interrupts[index]
    if (!interrupt) throw new Refusal('that question was already answered.')
    const value = resume(interrupt.value, answer)
    await this.call(`/threads/${id}/runs`, {
      assistant_id: this.config.assistant, metadata: { discord_user: answer.from.id },
      command: { resume: interrupt.id && interrupts.length > 1 ? { [interrupt.id]: value } : value },
    })
  }
  async stop(id: string) {
    const runs = z.array(z.object({ run_id: z.string(), status: z.string() })).parse(await this.call(`/threads/${id}/runs?limit=20`))
    const active = runs.filter(run => ['pending', 'running'].includes(run.status))
    if (!active.length) throw new Refusal('there is nothing running.')
    for (const run of active) await this.call(`/threads/${id}/runs/${run.run_id}/cancel?action=interrupt`, {})
  }
  async find(url: string) {
    return z.array(threadSchema.pick({ thread_id: true })).parse(await this.call('/threads/search', { metadata: { kaskord: this.name, discord: url }, limit: 1, select: ['thread_id'] }))[0]?.thread_id
  }
  /** Threads from elsewhere, such as a schedule, that ask for this bot with `kaskord: "<bot name>"` in their metadata. */
  async waiting() {
    const threads = z.array(threadSchema.pick({ thread_id: true, metadata: true })).parse(await this.call('/threads/search', { status: 'interrupted', metadata: { kaskord: this.name }, limit: 100, select: ['thread_id', 'metadata'] }))
    return threads.filter(thread => !thread.metadata?.discord).map(thread => thread.thread_id)
  }
  async read(id: string): Promise<Conversation> {
    const thread = await this.thread(id)
    const messages = z.array(messageSchema).catch([]).parse(thread.values?.messages)
    const interrupts = pending(thread)
    const failed = thread.status === 'error'
    return {
      title: text.safeParse(thread.metadata?.title).data ?? 'i have a question',
      status: thread.status === 'busy' ? 'working' : failed ? 'stuck' : interrupts.length ? 'waiting' : 'done',
      ...turns(messages.flatMap(happened), { busy: thread.status === 'busy', failed }),
      asks: interrupts.map((interrupt, index) => ({ id: askId(interrupt, index), questions: questions(interrupt.value), links: [] })),
    }
  }
}
