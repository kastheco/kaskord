import { createHash } from 'node:crypto'
import { z } from 'zod'
import { called, flaw, heading, inlined, isImage, isPdf, Refusal, request, RequestError, shown, signed, spaced, textOf, turns, type Agent, type Answer, type Ask, type Attachment, type Conversation, type Event, type Incoming, type Made, type Question, type Rating } from '../agent.ts'

/** Any agent on a LangGraph Agent Server: LangSmith managed agents, LangSmith deployments, or your own server. */
export const langsmithConfig = z.strictObject({
  url: z.url(),
  assistant: z.string().min(1).default('agent'),
  /** For agents that identify callers with a LangSmith api key. */
  api_key: z.string().min(1).optional(),
  /** For managed agents with `auth: "backend"`: the value of MDA_INGRESS_SECRET. */
  secret: z.string().min(1).optional(),
  /** Where thumbs on its answers are saved. With an `api_key`, that key is used when this is left out. */
  feedback: z.strictObject({
    key: z.string().min(1), url: z.url().default('https://api.smith.langchain.com'),
    /** The id of the tracing project. LangSmith's cloud refuses feedback without it from february 15, 2027. */
    project: z.uuid().optional(),
  }).optional(),
  /** Whether its model reads pdfs. One that doesn't fails, and keeps failing for as long as the pdf is in the thread. */
  pdfs: z.boolean().default(true),
})

const uuid = (text: string) => createHash('sha256').update(text).digest('hex').replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-8$3-8$4-$5')

const interruptSchema = z.object({ id: z.string().nullish(), value: z.unknown() })
const threadSchema = z.object({
  thread_id: z.string(), status: z.enum(['idle', 'busy', 'interrupted', 'error']),
  metadata: z.record(z.string(), z.unknown()).nullish(), values: z.record(z.string(), z.unknown()).nullish(),
  interrupts: z.record(z.string(), z.array(interruptSchema)).nullish(),
})
const stateSchema = z.object({ created_at: z.string(), values: z.record(z.string(), z.unknown()).nullish() })
const messageSchema = z.object({ id: z.string().nullish(), type: z.string().optional(), role: z.string().optional(), content: z.unknown(), artifact: z.unknown().optional(), tool_calls: z.array(z.object({ name: z.string() })).nullish().catch(undefined) })
const blockSchema = z.object({ type: z.string(), text: z.string().optional(), thinking: z.string().optional(), reasoning: z.string().optional(), summary: z.array(z.object({ text: z.string() })).optional() })
const named = z.object({ filename: z.string().optional() }).nullish().catch(undefined)
/** A file in a message. LangChain spells it differently in javascript, in python and in older versions, and some models bring a spelling of their own. */
const fileSchema = z.object({
  type: z.enum(['file', 'image', 'image_url', 'audio', 'video', 'text-plain']), filename: z.string().optional(), metadata: named, extras: named,
  mimeType: z.string().optional(), mime_type: z.string().optional(), data: z.string().optional(), base64: z.string().optional(), text: z.string().optional(), url: z.string().optional(),
  image_url: z.union([z.string(), z.object({ url: z.string() }).transform(({ url }) => url)]).optional(), file: z.object({ filename: z.string().optional(), file_data: z.string().optional() }).optional(),
  source: z.object({ media_type: z.string().optional(), data: z.string().optional(), url: z.string().optional() }).optional(),
})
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
/** LangChain's own wording, when an agent doesn't bring a better one. */
const standard = 'Tool execution requires approval'

function questions(value: unknown): Question[] {
  const requests = actions(value)
  if (requests) return requests.map(action => ({ text: action.description && !action.description.startsWith(standard) ? action.description : called(action.name, action.args), options: action.options }))
  const form = formSchema.safeParse(value).data
  return [{ text: form?.question ?? form?.message ?? shown(value), options: form?.options ?? form?.choices ?? [] }]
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

function filesIn(value: unknown, message: string): Made[] {
  return (Array.isArray(value) ? value : [value]).flatMap((found, index) => {
    const block = fileSchema.safeParse(found).data
    if (!block) return []
    const link = block.url ?? block.image_url ?? block.file?.file_data ?? block.source?.url ?? ''
    const inside = link.startsWith('data:') ? link.indexOf(',') : -1
    const base64 = block.base64 ?? block.data ?? block.source?.data ?? (inside > 0 ? link.slice(inside + 1) : undefined)
    const type = block.mimeType ?? block.mime_type ?? block.source?.media_type ?? (inside > 0 ? link.slice(5, inside).split(';')[0]! : block.type === 'text-plain' ? 'text/plain' : '')
    const ending = type === 'text/plain' ? 'txt' : type.split('/')[1]?.split(/[+;]/)[0]
    const name = block.filename ?? block.metadata?.filename ?? block.extras?.filename ?? block.file?.filename ?? `${block.type.replace(/_url$|-plain$/, '')}${ending ? `.${ending}` : ''}`
    return [{ id: `${message}:file:${index}`, name, ...(base64 ? { size: Math.floor(base64.length * 3 / 4) } : {}), load: async () => {
      if (base64) return Buffer.from(base64, 'base64')
      if (block.text !== undefined) return Buffer.from(block.text)
      // A model may have made up the address, so nothing is fetched from there.
      throw new Refusal(/^https?:\/\/[^\s<>`]+$/.test(link) ? `it's kept somewhere else: ${link}` : "the message doesn't have the file itself.")
    } }]
  })
}

/** A message in the agent's state, as what happened. Every model brings its reasoning in its own shape. */
function happened(message: z.infer<typeof messageSchema>, index: number): Event[] {
  if (message.type === 'human' || message.role === 'user') return [{ type: 'heard', waiting: true }]
  const id = message.id ?? `message-${index}`
  const made = (value: unknown) => filesIn(value, id).map(file => ({ type: 'made' as const, file }))
  // What a tool returns is for the model. Its artifact is for whoever shows the conversation.
  if (message.type === 'tool' || message.role === 'tool') return made(message.artifact)
  if (message.type !== 'ai' && message.role !== 'assistant') return []
  const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : z.array(z.unknown()).catch([]).parse(message.content).flatMap(block => blockSchema.safeParse(block).data ?? [])
  const reasoning = blocks.map(block => block.thinking ?? block.reasoning ?? block.summary?.map(part => part.text).join('\n\n') ?? '').join('\n\n').trim()
  const words = blocks.map(block => block.type === 'text' ? block.text ?? '' : '').join('').trim()
  const files = made(message.content)
  return [
    ...(reasoning ? [{ type: 'thought' as const, text: reasoning }] : []), ...files,
    // A picture can be the whole answer.
    ...(words || files.length ? [{ type: 'said' as const, id, text: words }] : []),
    ...(message.tool_calls ?? []).map(call => ({ type: 'used' as const, text: spaced(call.name) })),
  ]
}

export class LangsmithAgent implements Agent {
  readonly every = 3_000
  readonly settle = 1_500
  private readonly headers: Record<string, string>
  readonly rate?: Agent['rate']
  /** Who wrote the last answer that was looked at. */
  private writer: string | undefined
  /** Files that go out the way only claude reads them. */
  private readonly native = new WeakSet<Attachment>()
  constructor(private readonly config: z.infer<typeof langsmithConfig>, private readonly name: string) {
    // Every person shares one user id, because managed agents hide a thread from every other user. The message says who wrote it.
    this.headers = { ...(config.api_key ? { 'x-api-key': config.api_key } : {}), ...(config.secret ? { 'x-mda-ingress-secret': config.secret, 'x-mda-user-id': `kaskord:${name}` } : {}) }
    const feedback = config.feedback ?? (config.api_key ? { key: config.api_key, url: 'https://api.smith.langchain.com' } : undefined)
    if (feedback) this.rate = (id, message, rating) => this.save(feedback, id, message, rating)
  }
  /** Feedback belongs to a run, and in LangSmith a run is found by the id it has here. */
  private async save({ key, url, project }: { key: string; url: string; project?: string | undefined }, id: string, message: string, { from, good, gone }: Rating) {
    // The same thumb always has the same id, so it can be taken away again without keeping a list.
    const thumb = uuid(`${id}:${message}:${from.id}:${good}`)
    const at = `${url.replace(/\/$/, '')}/api/v1/feedback`
    const headers = { 'x-api-key': key }
    if (gone) return void await request(`${at}/${thumb}`, { method: 'DELETE', headers })
    const run = await this.origin(id, message)
    if (!run) throw new Refusal(`nothing says which run wrote message ${message} in ${id}`)
    await request(at, { method: 'POST', headers, body: { id: thumb, run_id: run, ...(project ? { session_id: project } : {}), key: 'thumbs', score: good ? 1 : 0, feedback_source: { type: 'api', metadata: { kaskord: this.name, from: from.name } } } }).catch(error => {
      // It is saved already.
      if (!(error instanceof RequestError && error.status === 409)) throw error
    })
  }
  /** The run that wrote a message: the oldest one that has it. Servers don't agree on which run comes first. */
  private async origin(id: string, message: string): Promise<string | undefined> {
    const runs = z.array(z.object({ run_id: z.string(), created_at: z.string() })).parse(await this.call(`/threads/${id}/runs?limit=100`)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    /** The newest state with this metadata, when it has the message. */
    const having = async (metadata: Record<string, string>) => z.array(stateSchema).parse(await this.call(`/threads/${id}/history`, { limit: 1, metadata }))
      .find(state => z.array(messageSchema).catch([]).parse(state.values?.messages).some(({ id }) => id === message))
    // Saved here before the first run, so a run from somewhere else wrote it. Only the thread can say which one.
    const saved = await having({ source: 'update' })
    if (saved && runs.every(run => Date.parse(saved.created_at) < Date.parse(run.created_at))) return z.uuid().safeParse((await this.thread(id)).metadata?.run).data
    let found: string | undefined
    for (const { run_id } of runs) {
      if (await having({ run_id })) found = run_id
      else if (found) break
    }
    return found
  }
  private call(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    return request(`${this.config.url.replace(/\/$/, '')}${path}`, { method, headers: this.headers, ...(body === undefined ? {} : { body }) })
  }
  private async thread(id: string) { return threadSchema.parse(await this.call(`/threads/${id}`)) }
  private async run(id: string, message: Incoming) {
    const [own, others] = [true, false].map(native => message.files.filter(file => this.native.has(file) === native)) as [Attachment[], Attachment[]]
    const text = signed(inlined({ ...message, files: others }))
    const blocks = [
      ...message.images.map(image => ({ type: 'image_url', image_url: { url: `data:${image.type};base64,${image.base64}` } })),
      ...own.map(file => ({ type: 'document', title: file.name, source: isPdf(file) ? { type: 'base64', media_type: 'application/pdf', data: file.base64 } : { type: 'text', media_type: 'text/plain', data: textOf(file) } })),
      ...others.filter(isPdf).map(({ name, base64 }) => ({ type: 'file', source_type: 'base64', mime_type: 'application/pdf', data: base64, metadata: { filename: name, title: name } })),
    ]
    return this.call(`/threads/${id}/runs`, {
      assistant_id: this.config.assistant, multitask_strategy: 'enqueue', metadata: { discord_user: message.from.id },
      input: { messages: [{ role: 'user', content: blocks.length ? [...blocks, { type: 'text', text }] : text }] },
    })
  }
  /**
   * Whether claude writes the answers. LangChain has one way to write a pdf that works in both languages and with every model, but in javascript, claude gets it twice. And text only fits in front of the words there, where an agent can take it for what the person typed.
   * Claude's own way has neither problem, and no other model knows it. Every answer says who wrote it: the last one here, or else in one of the bot's newest threads.
   */
  private async claude(messages: unknown) {
    const wrote = (messages: unknown) => z.array(z.object({ response_metadata: z.object({ model_provider: z.string() }) }).nullable().catch(null)).catch([]).parse(messages).findLast(Boolean)?.response_metadata.model_provider
    const here = wrote(messages)
    if (here) this.writer = here
    else this.writer ??= z.array(threadSchema.pick({ values: true })).parse(await this.call('/threads/search', { metadata: { kaskord: this.name }, status: 'idle', sort_by: 'updated_at', sort_order: 'desc', limit: 3, select: ['values'] })).map(({ values }) => wrote(values?.messages)).find(Boolean)
    return this.writer === 'anthropic'
  }
  /** This is where it's decided how a file goes out, because nothing has started yet, and a file that can't go out only costs itself. */
  async refuse(files: Attachment[], id?: string) {
    const readable = files.filter(file => isPdf(file) ? this.config.pdfs : !isImage(file) && textOf(file) !== undefined)
    // Pictures and pdfs stay in the thread, and its model gets all of them every time.
    const stays = (file: Attachment) => isImage(file) || isPdf(file)
    const messages = id && (readable.length || files.some(stays)) ? (await this.thread(id)).values?.messages ?? [] : []
    let room = 30_000_000 - (files.some(stays) ? JSON.stringify(messages).length : 0)
    let unknown = false
    try { if (readable.length && await this.claude(messages)) for (const file of readable) this.native.add(file) }
    catch (error) { console.error(`[${this.name}] could not find out which model answers: ${String(error)}`); unknown = true }
    return files.map(file => {
      if (isPdf(file) && !this.config.pdfs) return "my model can't read pdfs."
      if (!isImage(file) && !readable.includes(file)) return `i can only read pictures, ${this.config.pdfs ? 'pdfs ' : ''}and text up to 100 KB.`
      if (unknown && !isImage(file)) return "i couldn't hand it over. send it again."
      if (!stays(file)) return textOf(file)?.trim() ? undefined : "it's empty."
      return flaw(file) ?? ((room -= file.base64.length) < 0 ? 'this thread is full. ask in a new one.' : undefined)
    })
  }

  async start(message: Incoming) {
    const thread = threadSchema.pick({ thread_id: true }).parse(await this.call('/threads', { metadata: { kaskord: this.name, title: heading(message), discord: message.url } }))
    await this.run(thread.thread_id, message)
    return thread.thread_id
  }
  /** LangGraph only copies whole threads, and this one may have gone on since. */
  async fork(id: string, message: string, incoming: Incoming) {
    const { metadata, values } = await this.thread(id)
    const messages = z.array(messageSchema.loose()).parse(values?.messages)
    const at = messages.findIndex((found, index) => (found.id ?? `message-${index}`) === message)
    const { thread_id } = threadSchema.pick({ thread_id: true }).parse(await this.call('/threads', { metadata: { kaskord: this.name, title: heading(incoming), discord: incoming.url, graph_id: metadata?.graph_id ?? this.config.assistant } }))
    await this.call(`/threads/${thread_id}/state`, { values: { messages: messages.slice(0, at + 1) } })
    await this.run(thread_id, incoming)
    return thread_id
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
