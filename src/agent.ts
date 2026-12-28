import { inflateSync } from 'node:zlib'

/** Everything kaskord knows about an agent. Write one of these to connect a new kind of agent. */
export interface Agent {
  /** How often to look for news, in milliseconds. */
  readonly every: number
  /** How long to collect messages before sending them on, so a thought written in three messages arrives as one. */
  readonly settle: number
  /** Starts a conversation and returns its id. The id has to fit in 40 characters. */
  start(message: Incoming): Promise<string>
  /** Starts a conversation that goes on from one message of another, and leaves that one alone. Without this, people who reply to a post share the conversation behind it. */
  fork?(id: string, message: string, incoming: Incoming): Promise<string>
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
  /**
   * Gets what someone attached to one message, before the message itself. Says for each file why it can't take it, for people to read, or nothing when it can.
   * `id` is missing for the first message. Without this function, an agent only gets pictures.
   */
  refuse?(files: Attachment[], id?: string): (string | undefined)[] | Promise<(string | undefined)[]>
}
export type Rating = { from: Person; good: boolean; gone: boolean }

export type Person = { id: string; name: string; owner: boolean }
/** Something a person attached, with a name that is safe to show and to save under. The content can be anything. */
export type Attachment = { name: string; type: string; base64: string }
export type Image = Attachment
export type Incoming = { from: Person; text: string; images: Image[]; files: Attachment[]; url: string }

/** working: busy. waiting: a person has to do something. done: finished, or your turn. stuck: it failed. */
export type Status = 'working' | 'waiting' | 'done' | 'stuck'
export type Link = { label: string; url: string }
/** Something an agent did on its way to an answer: a few words of its own, or a tool it used. */
export type Thought = { text: string; id?: string; tool?: boolean }
/**
 * A file an agent made. The id has to stay the same, because it says whether the file was posted. `at` is when it was made, in milliseconds.
 * `load` can stop after `max` bytes, and is called again when it fails. A `Refusal` in it tells people why they don't get the file.
 */
export type Made = { id: string; name: string; size?: number; at?: number; load(max: number): Promise<Uint8Array> }
export type Message = { id: string; text: string; thoughts: Thought[]; files?: Made[] }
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

/** What happened in a conversation, as an adapter reports it. `waiting`: a person expects an answer. `news`: a person has to hear the next answer anyway. `made`: goes with the next answer. */
export type Event = { type: 'heard'; waiting: boolean } | { type: 'said'; id: string; text: string } | { type: 'thought' | 'used'; text: string } | { type: 'news' } | { type: 'made'; file: Made }
/**
 * Agents talk to themselves while they work, and it looks just like their answers. The last thing they say before they rest is the answer.
 * Everything before it is thinking. Machines write to agents too, and nobody has to read those answers.
 */
export function turns(events: Event[], state: { busy: boolean; failed: boolean }): { messages: Message[]; thinking: Thought[] } {
  const messages: Message[] = []
  let thoughts: Thought[] = [], files: Made[] = [], wanted = false
  const close = (finished: boolean) => {
    const at = thoughts.findLastIndex(thought => thought.id)
    // Interrupted halfway: what comes next answers this too.
    if (at < 0 || (!finished && at < thoughts.length - 1)) return
    const { id, text } = thoughts[at]!
    if (wanted) { messages.push({ id: id!, text, thoughts: thoughts.toSpliced(at, 1).filter(({ text }) => text), ...(files.length ? { files } : {}) }); files = [] }
    thoughts = []
    wanted = false
  }
  for (const event of events) {
    if (event.type === 'heard') { close(false); wanted ||= event.waiting }
    else if (event.type === 'news') wanted = true
    else if (event.type === 'made') files.push(event.file)
    else if (event.type === 'said') thoughts.push({ text: event.text, id: event.id })
    else thoughts.push({ text: event.text, ...(event.type === 'used' ? { tool: true } : {}) })
  }
  if (!state.busy) close(!state.failed)
  // The newest words may turn out to be the answer.
  return { messages, thinking: wanted ? thoughts.slice(0, thoughts.findLastIndex(thought => !thought.id) + 1).filter(({ text }) => text) : [] }
}
/** For files that only come with a time. Each one goes before the first message that `heard` puts after it. */
export function placed<T>(items: T[], happened: (item: T, index: number) => Event[], heard: (item: T) => string | null | undefined, files: Made[]): Event[] {
  const left = files.toSorted((a, b) => a.at! - b.at!)
  const until = (time: number) => { const next = left.findIndex(({ at }) => at! > time); return left.splice(0, next < 0 ? left.length : next).map((file): Event => ({ type: 'made', file })) }
  return [...items.flatMap((item, index) => { const at = heard(item); return [...(at ? until(Date.parse(at)) : []), ...happened(item, index)] }), ...until(Infinity)]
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

type Call = { method?: string; headers?: Record<string, string>; body?: unknown; timeout?: number }
async function call(url: string, init: Call): Promise<Response> {
  const reading = !init.method || init.method === 'GET'
  const form = init.body instanceof FormData
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      method: init.method ?? 'GET', headers: { ...init.headers, ...(init.body === undefined || form ? {} : { 'content-type': 'application/json' }) },
      ...(init.body === undefined ? {} : { body: form ? init.body as FormData : JSON.stringify(init.body) }), redirect: 'error', signal: AbortSignal.timeout(init.timeout ?? 20_000),
    })
    if (response.ok) return response
    // Only reads are repeated. A write that failed halfway may have worked, and repeating it would start the work twice.
    if (!reading || attempt >= 2 || (response.status !== 429 && response.status < 500)) throw new RequestError(response.status, new URL(url).pathname)
    await new Promise(resolve => setTimeout(resolve, Math.min(Number(response.headers.get('retry-after')) || 2 ** attempt, 20) * 1000))
  }
}
/** Calls an api. A `FormData` body goes as it is, and everything else as json. */
export async function request(url: string, init: Call): Promise<unknown> {
  const text = await (await call(url, init)).text()
  return text ? JSON.parse(text) : null
}
/** Gets a file, and gives up once it is bigger than `max`. Only for addresses from the agent's own service, never for one that a model or a person wrote. */
export async function download(url: string, max: number, headers: Record<string, string> = {}): Promise<Uint8Array> {
  const { body } = await call(url, { headers, timeout: 60_000 })
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of body ?? []) {
    if ((size += part.length) > max) throw new Refusal(`it's bigger than ${sized(max)}.`)
    parts.push(part)
  }
  return Buffer.concat(parts)
}
export const sized = (bytes: number) => bytes < 1e6 ? `${Math.ceil(bytes / 1000)} KB` : `${Number((bytes / 1e6).toFixed(1))} MB`
export class RequestError extends Error {
  constructor(readonly status: number, path: string) { super(`${status} from ${path}`) }
}

/** The last line says who wrote it, so nothing may come after it. A line like that inside the text is someone else's, so it loses its dash. Only such lines are looked at closely, because that takes long for a line full of dashes. */
export const signed = (message: Pick<Incoming, 'from' | 'text' | 'url'>) =>
  `${message.text.replace(/^.+, in discord: .*$/gm, line => line.replace(/^([^\p{L}\p{N}]*?)—(?=.+, in discord: )/u, '$1-'))}\n\n— ${message.from.name}${message.from.owner ? ' (owner)' : ''}, in discord: ${message.url}`
export const isSigned = (text: string) => /\n— .+, in discord: https:\/\/discord\.com\//.test(text)
export const heading = (message: Incoming) => message.text.trim().split('\n', 1)[0]!.slice(0, 100)

/** The pictures that every model with eyes takes. */
export const isImage = (file: Pick<Attachment, 'type'>) => /^image\/(png|jpeg|gif|webp)$/.test(file.type)
export const isPdf = (file: Attachment) => file.base64.startsWith('JVBERi')
const kinds: [RegExp, string][] = [[/^\x89PNG\r\n/, 'image/png'], [/^\xff\xd8\xff/, 'image/jpeg'], [/^GIF8/, 'image/gif'], [/^RIFF[^]{4}WEBP/, 'image/webp'], [/^%PDF-/, 'application/pdf']]
/** What a file really is. The name and the type are only what someone calls it, and a model fails on a picture that isn't one. */
export function typeOf(data: Uint8Array, claimed: string) {
  const start = Buffer.from(data.subarray(0, 12)).toString('latin1')
  return kinds.find(([pattern]) => pattern.test(start))?.[1] ?? (kinds.some(([, type]) => type === claimed) ? 'application/octet-stream' : claimed)
}
const tooLong = 'it has more than 600 pages.'
/** Why a model turns a pdf down. The pdf stays in the conversation, so everything after it would fail as well. */
export function flaw(file: Attachment): string | undefined {
  if (!isPdf(file)) return undefined
  const data = Buffer.from(file.base64, 'base64'), text = data.toString('latin1')
  if (/\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(text)) return "it's locked. save it without a password and send it again."
  if (!text.includes('startxref')) return "it's damaged."
  const long = (part: string) => {
    for (const { index, 1: count } of part.matchAll(/\/Count\s+(\d+)/g)) {
      if (Number(count) <= 600) continue
      // Bookmarks are counted as well, next to the first and the last one.
      const around = part.slice(Math.max(0, index - 200), index).split(/<<|>>/).at(-1)! + part.slice(index, index + 200).split(/<<|>>/, 1)[0]
      if (!/\/(?:First|Last|Outlines)\b/.test(around)) return true
    }
    return false
  }
  if (long(text)) return tooLong
  // The number of pages is often in a packed part. Nothing else runs while one is unpacked, so this ends after 20 MB.
  let room = 20_000_000
  for (let at = -1; room > 0 && (at = text.indexOf('/ObjStm', at + 1)) >= 0;) {
    room -= 10_000
    const start = /stream\r?\n/.exec(text.slice(at, at + 500))
    if (!start) continue
    room -= 1_000_000
    try {
      const part = inflateSync(data.subarray(at + start.index + start[0].length), { maxOutputLength: 1_000_000 })
      room += 1_000_000 - part.length
      if (long(part.toString('latin1'))) return tooLong
    } catch { /* not a part that says anything */ }
  }
  return undefined
}
const longest = 100_000
/** What a text file says, when it is short enough to be part of a message. */
export function textOf(file: Attachment): string | undefined {
  if (file.base64.length > longest * 4 / 3 + 4 || isPdf(file)) return undefined
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(file.base64, 'base64'))
    return text.includes('\0') ? undefined : text
  } catch { return undefined }
}
/** The same message with its short text files in front, for agents that take plain text. */
export const inlined = (message: Incoming): Incoming => ({ ...message, text: [...message.files.flatMap(file => {
  const text = textOf(file)
  return text === undefined ? [] : [`<file name="${file.name}">\n${text.replaceAll('</file', '< /file')}\n</file>`]
}), message.text].filter(Boolean).join('\n\n') })

/** An answer in words, for agents that take plain text. */
export const spelled = (ask: Ask, answer: Answer) => ask.questions.map((question, index) => {
  return `${index + 1}. Q: ${question.text}\n   A: ${said(question, answer.replies[index]) || '(no answer)'}`
}).join('\n')
