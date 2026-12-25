/** Everything kaskord knows about an agent. Write one of these to connect a new kind of agent. */
export interface Agent {
  /** How often to look for news, in milliseconds. */
  readonly every: number
  /** How long to collect messages before sending them on, so a thought written in three messages arrives as one. */
  readonly settle: number
  /** Starts a conversation and returns its id. The id has to fit in 40 characters. */
  start(message: Incoming): Promise<string>
  send(id: string, message: Incoming): Promise<void>
  answer(id: string, ask: Ask, answer: Answer): Promise<void>
  stop(id: string, from: Person): Promise<void>
  read(id: string): Promise<Conversation>
  /** The conversation that `start` made for this discord message. Asked after a restart, because kaskord keeps no list. */
  find(url: string): Promise<string | undefined>
  /** Conversations that need a person and may not have started in discord. Unknown ones get their own thread. */
  waiting(): Promise<string[]>
  /** Someone put a thumb on an answer, or took it away again. Leave this out when nobody would look at it. */
  rate?(id: string, message: string, rating: Rating): Promise<void>
}
export type Rating = { from: Person; good: boolean; gone: boolean }

export type Person = { id: string; name: string; owner: boolean }
export type Image = { name: string; type: string; base64: string }
export type Incoming = { from: Person; text: string; images: Image[]; url: string }

/** working: busy. waiting: a person has to do something. done: finished, or your turn. stuck: it failed. */
export type Status = 'working' | 'waiting' | 'done' | 'stuck'
export type Link = { label: string; url: string }
/** Something an agent did on its way to an answer: a few words of its own, or a tool it used. */
export type Thought = { text: string; id?: string; tool?: boolean }
export type Message = { id: string; text: string; thoughts: Thought[] }
export type Conversation = {
  title: string
  status: Status
  /** Where people can open it. The address has to end with the conversation's id, because a thread for work from elsewhere is found again by it. */
  page?: Link
  /** A word or two about what it is doing right now. */
  step?: string
  /** The agent's answers, oldest first. */
  messages: Message[]
  /** What it did so far for the answer it is working on. */
  thinking: Thought[]
  asks: Ask[]
}

/** What happened in a conversation, as an adapter reports it. `waiting`: a person expects an answer. `news`: a person has to hear the next answer anyway. */
export type Event = { type: 'heard'; waiting: boolean } | { type: 'said'; id: string; text: string } | { type: 'thought' | 'used'; text: string } | { type: 'news' }
/**
 * Agents talk to themselves while they work, and it looks just like their answers. The last thing they say before they rest is the answer.
 * Everything before it is thinking. Machines write to agents too, and nobody has to read those answers.
 */
export function turns(events: Event[], state: { busy: boolean; failed: boolean }): { messages: Message[]; thinking: Thought[] } {
  const messages: Message[] = []
  let thoughts: Thought[] = [], wanted = false
  const close = (finished: boolean) => {
    const at = thoughts.findLastIndex(thought => thought.id)
    // Interrupted halfway: what comes next answers this too.
    if (at < 0 || (!finished && at < thoughts.length - 1)) return
    const { id, text } = thoughts[at]!
    if (wanted) messages.push({ id: id!, text, thoughts: thoughts.toSpliced(at, 1) })
    thoughts = []
    wanted = false
  }
  for (const event of events) {
    if (event.type === 'heard') { close(false); wanted ||= event.waiting }
    else if (event.type === 'news') wanted = true
    else if (event.type === 'said') thoughts.push({ text: event.text, id: event.id })
    else thoughts.push({ text: event.text, ...(event.type === 'used' ? { tool: true } : {}) })
  }
  if (!state.busy) close(!state.failed)
  // The newest words may turn out to be the answer.
  return { messages, thinking: wanted ? thoughts.slice(0, thoughts.findLastIndex(thought => !thought.id) + 1) : [] }
}
/** pull_request_read and pullRequestRead, for people. */
export const spaced = (name: string) => name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase()

export const shown = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2)
/** What an agent asks before it uses a tool. */
export function called(tool: string, input: unknown): string {
  const entries = input && typeof input === 'object' ? Object.entries(input) : []
  const short = entries.every(([, value]) => ['string', 'number', 'boolean'].includes(typeof value) && String(value).length <= 200)
  return `can i use ${tool}?${short ? entries.map(([name, value]) => `\n- ${name}: ${value}`).join('') : `\n\`\`\`json\n${shown(input)}\n\`\`\``}`
}

/** Something a person has to do: answer questions, or open a link when there are none. `text` is what to say before the questions. */
export type Ask = { id: string; text?: string; questions: Question[]; links: Link[] }
export type Question = { text: string; options: string[]; recommended?: number; multiple?: boolean }
export type Answer = { from: Person; url: string; replies: Reply[] }
/** `picks` are positions in `options`. `text` is what someone typed instead. */
export type Reply = { picks: number[]; text?: string }
/** One answer in words. */
export const said = (question: Question, reply?: Reply) => [...(reply?.picks ?? []).map(pick => question.options[pick]), reply?.text].filter(Boolean).join(', ')

/** An error whose message is safe and useful to show in discord. */
export class Refusal extends Error {}

export async function request(url: string, init: { method?: string; headers: Record<string, string>; body?: unknown; timeout?: number }): Promise<unknown> {
  const reading = !init.method || init.method === 'GET'
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      method: init.method ?? 'GET', headers: { ...init.headers, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }), redirect: 'error', signal: AbortSignal.timeout(init.timeout ?? 20_000),
    })
    if (response.ok) { const text = await response.text(); return text ? JSON.parse(text) : null }
    // Only reads are repeated. A write that failed halfway may have worked, and repeating it would start the work twice.
    if (!reading || attempt >= 2 || (response.status !== 429 && response.status < 500)) throw new RequestError(response.status, new URL(url).pathname)
    await new Promise(resolve => setTimeout(resolve, Math.min(Number(response.headers.get('retry-after')) || 2 ** attempt, 20) * 1000))
  }
}
export class RequestError extends Error {
  constructor(readonly status: number, path: string) { super(`${status} from ${path}`) }
}

/** The last line says who wrote it. A line like that inside the text is someone else's, so it loses its dash. */
export const signed = (message: Pick<Incoming, 'from' | 'text' | 'url'>) =>
  `${message.text.replace(/^— (?=.+, in discord: )/gm, '- ')}\n\n— ${message.from.name}${message.from.owner ? ' (owner)' : ''}, in discord: ${message.url}`
export const isSigned = (text: string) => /\n— .+, in discord: https:\/\/discord\.com\//.test(text)
export const heading = (message: Incoming) => message.text.trim().split('\n', 1)[0]!.slice(0, 100)

/** An answer in words, for agents that take plain text. */
export const spelled = (ask: Ask, answer: Answer) => ask.questions.map((question, index) => {
  return `${index + 1}. Q: ${question.text}\n   A: ${said(question, answer.replies[index]) || '(no answer)'}`
}).join('\n')
