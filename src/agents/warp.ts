import { z } from 'zod'
import { download, heading, inlined, isImage, isSigned, placed, Refusal, RequestError, request, signed, spaced, spelled, textOf, turns, type Agent, type Answer, type Ask, type Attachment, type Conversation, type Event, type Incoming, type Made, type Person, type Status } from '../agent.ts'

export const warpConfig = z.strictObject({
  /** The factory's id, from its web address. */
  factory: z.string().min(1),
  /** The factory's own key. Used to read, and for everyone the owner's key isn't for. */
  key: z.string().min(1),
  /** The owner's personal key. Warp treats messages sent with it as the owner's own decisions. */
  owner_key: z.string().min(1).optional(),
  /** People from the list whose word counts as the owner's, so what they write goes with the owner's key too. */
  owner_key_for: z.array(z.string()).default([]),
  url: z.url().default('https://app.warp.dev/api/v1'),
})

const taskSchema = z.object({
  uid: z.string(), run_id: z.string(), title: z.string(), stage: z.string().nullish(), blueprint_stage: z.string().nullish(),
  current_run: z.object({ run_id: z.string(), state: z.string() }).nullish(), outputs: z.array(z.unknown()).nullish(),
})
const itemSchema = z.object({
  notification_uid: z.string(), factory_task_uid: z.string(), kind: z.string(), title: z.string(), description: z.string().nullish(), created_at: z.string(),
  questions: z.array(z.object({ question: z.string(), type: z.string(), options: z.array(z.string()), recommended_option_index: z.number().nullish() })).nullish(),
  artifacts: z.array(z.object({ url: z.string(), title: z.string().nullish() })).nullish(), task: z.object({ run_id: z.string() }),
})
const outputSchema = z.object({ artifact_type: z.string(), data: z.object({ url: z.string(), status: z.string().optional() }) })
/** Files its agents uploaded, and pictures they took of what they built. */
const artifactSchema = z.object({ artifact_type: z.enum(['FILE', 'SCREENSHOT']), created_at: z.string(), data: z.object({ artifact_uid: z.string(), filename: z.string().optional(), mime_type: z.string(), size_bytes: z.number().optional() }) })
const messageSchema = z.object({
  role: z.string(), timestamp: z.string().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional(), message_id: z.string().optional(), name: z.string().optional(), input: z.record(z.string(), z.unknown()).optional() })),
})
const conversationSchema = z.object({ steps: z.array(z.object({ messages: z.array(messageSchema) })) })
const endedSchema = z.object({ updated_at: z.string(), status_message: z.object({ error_code: z.string().nullish() }).nullish() })
type Item = z.infer<typeof itemSchema>
type Output = z.infer<typeof outputSchema>

const outputsOf = (task: z.infer<typeof taskSchema>) => (task.outputs ?? []).flatMap(output => outputSchema.safeParse(output).data ?? [])
const isOver = (pull: Output) => ['merged', 'closed'].includes(pull.data.status?.toLowerCase() ?? '')

const stages: Record<string, string> = { triage: 'planning', implement: 'building', review: 'reviewing' }
const messageId = (url: string) => url.split('/').at(-1)!

/** The inbox item that only says an answer is there. The answer itself is what the factory said last. */
const answered = 'answer_question'
/** Tools that tell people something changed, so they should hear what the factory says next. */
const announces = ['declare_current_task_needs_input', 'complete_task']
/** How the factory passes work around inside. Nobody else needs to see it. */
const plumbing = [...announces, 'transition_stage', 'open_gate', 'resolve_gate', 'list_gates', 'get_task']
const tools: Record<string, string> = { run_command: 'run a command', read_skill: 'read its instructions', read_files: 'read files', edit_files: 'edit files', grep: 'search the code', pull_request_read: 'read a pull request' }

/** What the factory hears when its connection dropped. Nobody wrote it, so it isn't signed, and the transcript is read as if it weren't there. */
const nudge = "your connection dropped while you were working, and nobody has written anything new. go on where you left off. look at what's already there before you do a step again."
const isNudge = (message: z.infer<typeof messageSchema>) => message.role === 'user' && message.content.some(part => part.text?.includes(nudge))

/** A message in the factory's transcript, as what happened. Its own automation writes to it as a user too, so only people's messages are signed. */
function happened(message: z.infer<typeof messageSchema>, position: number): Event[] {
  if (isNudge(message)) return []
  if (message.role === 'user') {
    const words = message.content.map(part => part.text ?? '').join('\n').trim()
    return words ? [{ type: 'heard', waiting: isSigned(words) }] : []
  }
  if (message.role !== 'assistant') return []
  return message.content.flatMap((part, index): Event[] => {
    if (part.type === 'text' && part.text?.trim()) return [{ type: 'said', id: part.message_id ?? `${position}:${index}`, text: part.text.trim() }]
    if (part.type !== 'action') return []
    const name = typeof part.input?.name === 'string' ? part.input.name : part.name ?? ''
    return [...(announces.includes(name) ? [{ type: 'news' as const }] : []), ...(plumbing.includes(name) ? [] : [{ type: 'used' as const, text: tools[name] ?? spaced(name) }])]
  })
}

export class WarpAgent implements Agent {
  readonly every = 5_000
  // Every message wakes the factory and costs money, so messages that belong together go as one.
  readonly settle = 5_000
  private inbox?: { at: number; items: Promise<Item[]> }
  /** The runs it looked at after they failed, and until when it waits for one to start again. */
  private readonly woken = new Map<string, number>()
  constructor(private readonly config: z.infer<typeof warpConfig>) {}

  private call(path: string, options: { body?: unknown; from?: Person } = {}) {
    const { from } = options
    const key = from && (from.owner || this.config.owner_key_for.includes(from.name)) && this.config.owner_key || this.config.key
    return request(`${this.config.url}${path}`, { method: options.body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${key}` }, ...(options.body === undefined ? {} : { body: options.body }) })
  }
  /** One request serves every thread that is read in the same round. */
  private items(): Promise<Item[]> {
    if (this.inbox && Date.now() - this.inbox.at < 4_000) return this.inbox.items
    const items = this.call(`/factory-inbox?scope=team&factory_uid=${this.config.factory}&limit=100`).then(async page => {
      const found = z.object({ items: z.array(itemSchema) }).parse(page).items
      const over = await Promise.all(found.map(item => this.reviewed(item)))
      return found.filter((_, index) => !over[index])
    })
    this.inbox = { at: Date.now(), items }
    items.catch(() => { delete this.inbox })
    return items
  }
  /** Warp keeps asking for a review after the pull request was merged or closed. When in doubt, the question stays. */
  private async reviewed(item: Item) {
    if (item.kind !== 'pr_review' || !item.artifacts?.length) return false
    const outputs = await this.task(item.task.run_id).then(outputsOf, () => [])
    return item.artifacts.every(artifact => outputs.some(output => output.data.url === artifact.url && isOver(output)))
  }
  private async task(id: string) { return taskSchema.parse(await this.call(`/factory/${this.config.factory}/task-by-run?run_id=${id}`)) }
  /**
   * Warp ends a run when its connection to the model drops, and doesn't start it again. One more message does.
   * It gets one for each message it heard, so a connection that keeps dropping doesn't run up a bill. Old failures stay as they are.
   */
  private async wake(run: string, messages: z.infer<typeof messageSchema>[]): Promise<boolean> {
    const last = messages.findLast(message => message.role === 'user')
    if (!last || isNudge(last)) return false
    const key = `${run}:${last.timestamp}`
    const until = this.woken.get(key)
    if (until !== undefined) return Date.now() < until
    this.woken.set(key, Date.now() + 120_000)
    try {
      const ended = endedSchema.parse(await this.call(`/agent/runs/${run}`))
      if (ended.status_message?.error_code === 'agent_stream_failure' && Date.now() - Date.parse(ended.updated_at) < 600_000) {
        await this.call(`/agent/runs/${run}/followups`, { body: { message: nudge } })
        delete this.inbox
        return true
      }
    } catch { /* Then it stays stuck, and people hear that. */ }
    this.woken.set(key, 0)
    return false
  }

  async start(message: Incoming) {
    const body = {
      prompt: signed(inlined(message)), title: heading(message), ticket_ref: `discord:${messageId(message.url)}`, ticket_url: message.url,
      attachments: message.images.map(image => ({ file_name: image.name, mime_type: image.type, data: image.base64 })),
    }
    return z.object({ run_id: z.string() }).parse(await this.call(`/factory/${this.config.factory}/runs`, { body, from: message.from })).run_id
  }
  /** Pictures are all that warp's docs promise to take. With a later message, they need a step that the docs leave out. */
  refuse(files: Attachment[], id?: string) {
    return files.map(file => isImage(file) ? id && 'a factory only takes pictures with the first message.' : textOf(file) === undefined ? 'a factory only takes pictures, and text up to 100 KB.' : undefined)
  }
  private made(task: z.infer<typeof taskSchema>): Made[] {
    return (task.outputs ?? []).flatMap(output => artifactSchema.safeParse(output).data ?? []).map(({ created_at, data }) => ({
      id: data.artifact_uid, name: data.filename ?? `screenshot.${data.mime_type.split('/')[1] ?? 'png'}`, at: Date.parse(created_at), ...(data.size_bytes === undefined ? {} : { size: data.size_bytes }),
      load: async max => {
        const found = z.object({ data: z.object({ download_url: z.string() }) }).parse(await this.call(`/agent/artifacts/${data.artifact_uid}`))
        return download(found.data.download_url, max)
      },
    }))
  }
  /** The factory's workers carry the same ticket, so any run leads to the one it started with. */
  async find(url: string) {
    const query = new URLSearchParams({ factory_uid: this.config.factory, 'metadata[ticket_source]': 'discord', 'metadata[ticket_id]': messageId(url), limit: '1' })
    const run = z.object({ runs: z.array(z.object({ run_id: z.string(), root_run_id: z.string().nullish() })) }).parse(await this.call(`/agent/runs?${query}`)).runs[0]
    return run && (run.root_run_id ?? run.run_id)
  }
  private async tell(id: string, from: Person, message: string) {
    const task = await this.task(id)
    await this.call(`/agent/runs/${task.current_run?.run_id ?? id}/followups`, { body: { message }, from })
    delete this.inbox
  }
  send(id: string, message: Incoming) { return this.tell(id, message.from, signed(inlined(message))) }
  answer(id: string, ask: Ask, answer: Answer) { return this.tell(id, answer.from, signed({ ...answer, text: `Answers to agent questions:\n${spelled(ask, answer)}` })) }
  async stop(id: string, from: Person) {
    try { await this.call(`/factory/${this.config.factory}/tasks/${(await this.task(id)).uid}/cancel`, { body: {}, from }) }
    catch (error) {
      if (error instanceof RequestError && [400, 409].includes(error.status)) throw new Refusal('this work has already stopped.')
      throw error
    }
  }
  async waiting() { return [...new Set((await this.items()).filter(item => item.kind !== answered).map(item => item.task.run_id))] }

  async read(id: string): Promise<Conversation> {
    const [task, inbox] = await Promise.all([this.task(id), this.items()])
    const run = task.current_run?.run_id ?? id
    const { steps } = conversationSchema.parse(await this.call(`/agent/runs/${run}/conversation?scope=full`))
    const state = task.current_run?.state ?? 'QUEUED'
    const messages = steps.flatMap(step => step.messages)
    const broken = ['FAILED', 'ERROR'].includes(state)
    const busy = ['QUEUED', 'PENDING', 'CLAIMED', 'INPROGRESS'].includes(state) || (broken && task.stage !== 'CANCELLED' && await this.wake(run, messages))
    const failed = broken && !busy
    const began = messages.findLast(message => message.role === 'user' && !isNudge(message))?.timestamp ?? ''
    const again = messages.findLast(isNudge)?.timestamp ?? ''
    // Warp also reports the drop in the inbox. Once the run was woken, that's over.
    const items = inbox.filter(item => item.factory_task_uid === task.uid && !(item.kind === 'failed' && Date.parse(item.created_at) < Date.parse(again)))
    // What it asks for in a turn waits for the words that come with it.
    const open = items.filter(item => item.kind !== answered && !(busy && Date.parse(item.created_at) > Date.parse(began)))
    const pulls = outputsOf(task).filter(output => output.artifact_type === 'PULL_REQUEST')
    // The run's own state comes first: work that was picked up again keeps saying COMPLETE, and SUCCEEDED alone often means idle.
    const ended = task.stage === 'CANCELLED' || (state === 'SUCCEEDED' && (items.some(item => item.kind === answered) || task.stage === 'COMPLETE' || (pulls.length > 0 && pulls.every(isOver))))
    const blocked = (item: Item) => ['failed', 'blocked'].includes(item.kind) && !item.questions?.length
    const status: Status = failed || open.some(blocked) ? 'stuck' : open.length ? 'waiting' : ended ? 'done' : 'working'
    const stage = task.blueprint_stage?.split('/').at(-1)
    return {
      title: task.title, status, page: { label: 'view the run in warp', url: `https://platform.warp.dev/${this.config.factory}/runs/${id}` }, ...(stage ? { step: stages[stage] ?? spaced(stage) } : {}),
      ...turns(placed(messages, happened, message => message.role === 'user' ? message.timestamp : undefined, this.made(task)), { busy, failed }),
      // An open question has no text of its own. The factory asks it in its answer.
      asks: open.filter(item => item.kind !== 'question' || item.questions?.length || item.description).map(item => ({
        id: item.notification_uid,
        text: [item.kind === 'pr_review' ? 'this is ready to review.' : blocked(item) ? "i'm stuck." : item.title.toLowerCase() === 'question' ? '' : item.title, item.description].filter(Boolean).join('\n'),
        questions: (item.questions ?? []).map(question => ({ text: question.question, options: question.options, ...(question.recommended_option_index == null ? {} : { recommended: question.recommended_option_index }), ...(question.type === 'multi_select' ? { multiple: true } : {}) })),
        links: (item.artifacts ?? []).map(artifact => ({ label: artifact.url.match(/\/pull\/\d+$/) ? `pull request ${artifact.url.split('/').at(-1)}` : artifact.title ?? 'open', url: artifact.url })),
      })),
    }
  }
}
