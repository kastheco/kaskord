import { createHash } from 'node:crypto'
import { ButtonStyle, ComponentType, MessageFlags, TextInputStyle, type Message as DiscordMessage } from 'discord.js'
import type { Ask, Link, Made, Message, Question, Thought } from './agent.ts'
import { clip, hide, lasted, oneLine, pieces, type Format } from './format.ts'

export const hash = (text: string, length = 10) => createHash('sha256').update(text).digest('base64url').slice(0, length)

/** The buttons under a message carry which conversation and question they belong to, so they still work after a restart. */
export const pack = (...parts: string[]) => parts.join('|')
export const unpack = (id: string) => { const [action = '', conversation = '', key = '', extra = ''] = id.split('|'); return { action, conversation, key, extra } }
/** A part of a message, the way discord sends and stores it. */
export type Part = { type: number; id?: number; content?: string; custom_id?: string; style?: number; disabled?: boolean; components?: Part[]; accessory?: Part; [more: string]: unknown }
export const controls = (parts: Part[]) => parts.flatMap(part => [...part.components ?? [], ...(part.accessory ? [part.accessory] : [])]).flatMap(control => control.custom_id ? [{ ...unpack(control.custom_id), closed: control.disabled === true }] : [])
/** What people could pick, in small letters. */
export const offered = (parts: Part[]) => parts.flatMap(part => part.components ?? []).flatMap(control => [...(control.custom_id && unpack(control.custom_id).action === 'pick' ? [String(control.label)] : []), ...((control.options as { label: string }[] | undefined) ?? []).map(option => option.label)]).map(label => label.toLowerCase())

type Button = { label: string; id?: string; url?: string; style?: ButtonStyle }
const rows = (buttons: Button[]): Part[] => {
  const usable = buttons.filter(button => !button.url || (/^https:\/\//.test(button.url) && button.url.length <= 512)).slice(0, 10)
  return Array.from({ length: Math.ceil(usable.length / 5) }, (_, row) => ({
    type: ComponentType.ActionRow, components: usable.slice(row * 5, row * 5 + 5).map(button => ({
      type: ComponentType.Button, label: clip(button.label, 80), ...(button.url ? { style: ButtonStyle.Link, url: button.url } : { style: button.style ?? ButtonStyle.Secondary, custom_id: button.id! }),
    })),
  }))
}
const linkButtons = (links: Link[]) => links.slice(0, 5).map(link => ({ label: link.label, url: link.url }))

type Layout = 'none' | 'buttons' | 'menu' | 'text' | 'form'
export function layout(questions: Question[]): Layout {
  const only = questions[0]
  if (!only) return 'none'
  if (questions.length > 1) return questions.length <= 5 ? 'form' : 'text'
  if (!only.options.length || only.options.length > 25) return 'text'
  return !only.multiple && only.options.length <= 4 && only.options.every(option => option.length <= 38) ? 'buttons' : 'menu'
}
/** A small line under the first thing an agent says, for whoever wants to see the work itself. */
export const withPage = (text: string, page?: Link) => page ? `${text}\n-# [${page.label}](${page.url})` : text
export const withoutPage = (text: string) => text.replace(/\n-# \[[^\]\n]*\]\(\S+\)(?=(?:\n<@\d+>(?: <@\d+>)*)?$)/, '')
/** What a thread says when its message went to a conversation in another one, and where that is. After a restart, nothing else shows it. */
export const pointing = (url: string) => `this is already being talked about here: ${url}\ni passed your reply on, and the answer comes there.`
export const pointed = (text = '') => text.match(/^this is already being talked about here: https:\/\/discord\.com\/channels\/\d+\/(\d+)\n/)?.[1]
/** The recommended option goes first. */
const ordered = (question: Question) => question.options.map((text, index) => ({ text, index, recommended: index === question.recommended })).sort((a, b) => Number(b.recommended) - Number(a.recommended))
const choices = (question: Question) => ordered(question).map(option => ({ label: clip(option.text, 100), value: String(option.index), ...(option.recommended ? { default: true } : {}) }))
const listed = (question: Question) => question.options.map((option, index) => `- ${option}${index === question.recommended ? ' **(suggested)**' : ''}`).join('\n')

/** Discord keeps a number on each part of a message. It says which question this is, also when there is nothing to click. */
export const askKey = (ask: Ask) => String(createHash('sha256').update(ask.id).digest().readUInt32BE() % 2_000_000_000 + 1000)
/** A question is a normal message, with the ways to answer under it. */
export function askMessage(conversation: string, ask: Ask, pings: string[], format: Format, page?: Link) {
  const key = askKey(ask)
  const kind = layout(ask.questions)
  const id = (action: string, extra = '') => pack(action, conversation, key, extra)
  const many = ask.questions.length > 1
  const text = [ask.text || (many ? 'a few questions:' : ''), ...ask.questions.map((question, index) => {
    const visible = kind === 'buttons' || (kind === 'menu' && question.options.every(option => option.length <= 100))
    return [`${many ? `${index + 1}. ` : ''}${question.text}`, visible ? '' : listed(question)].filter(Boolean).join('\n')
  })].filter(Boolean).join('\n\n')
  const other = { label: 'something else', id: id('other') }
  const only = ask.questions[0]
  const parts = kind === 'none' ? rows(linkButtons(ask.links))
    : kind === 'buttons' ? rows([...ordered(only!).map(option => ({ label: option.text, id: id('pick', String(option.index)), style: option.recommended ? ButtonStyle.Primary : ButtonStyle.Secondary })), other])
    : kind === 'menu' ? [{ type: ComponentType.ActionRow, components: [{ type: ComponentType.StringSelect, custom_id: id('menu'), placeholder: only!.multiple ? 'pick one or more' : 'pick one', min_values: 1, max_values: only!.multiple ? only!.options.length : 1, options: ordered(only!).map(option => ({ label: clip(option.text, 100), value: String(option.index), ...(option.recommended ? { description: 'suggested' } : {}) })) }] }, ...rows([other])]
    : rows([{ label: 'answer', id: id('form'), style: ButtonStyle.Primary }, ...linkButtons(ask.links)])
  const mentions = pings.map(id => `<@${id}>`).join(' ')
  return { flags: MessageFlags.IsComponentsV2, allowed_mentions: { parse: [], users: pings }, components: [{ type: ComponentType.TextDisplay, id: Number(key), content: withPage(`${mentions} ${clip(format(text), 3300)}`.trim(), page) }, ...parts] }
}

/** The same message once it is settled: nothing left to click, and a small line that says what happened. */
export const settled = (parts: Part[], note: string, picked?: number) => ({
  flags: MessageFlags.IsComponentsV2, allowed_mentions: { parse: [] },
  components: [...parts.map(part => !part.components ? part : { ...part, components: part.components.map(control => {
    if (!control.custom_id) return control
    const { action, extra } = unpack(control.custom_id)
    return { ...control, disabled: true, ...(control.type === ComponentType.Button ? { style: action === 'pick' && extra === String(picked) ? ButtonStyle.Success : ButtonStyle.Secondary } : {}) }
  }) }), { type: ComponentType.TextDisplay, content: `-# ${clip(oneLine(note), 500)}` }],
})

/** Marks what the bot says about files. An agent can write the same words. */
export const noteId = 101
export const noted = (lines: string[]) => ({ components: [{ type: ComponentType.TextDisplay, id: noteId, content: clip(lines.join('\n'), 4000) }] })
export type Left = { name: string; why: string }
export const leftOut = (what: string, files: Left[]) => files.map(({ name, why }) => `📎 ${what} \`${name}\`. ${why}`)
/** Where to look for files that aren't here. */
export const elsewhere = (text: string, page?: Link) => `📎 ${text}${page ? ` [${page.label}](${page.url})` : ''}`
export const fileKey = (file: Made) => hash(file.id, 12)
/** Discord keeps this with a file, for people who can't see it. After a restart, the key says which file it is. */
export const labelled = (name: string, file: Made) => `${name} (${fileKey(file)})`
/** What a thread shows about files: the keys of those that are there, and the names in the notes. */
export function filesIn(messages: DiscordMessage[]) {
  const notes = messages.flatMap(message => message.components.map(part => part.toJSON() as unknown as Part)).filter(part => part.id === noteId)
  return {
    keys: new Set(messages.flatMap(message => [...message.attachments.values()]).flatMap(file => file.description?.match(/\(([\w-]{12})\)$/)?.[1] ?? [])),
    names: new Set(notes.flatMap(note => [...note.content!.matchAll(/`([^`]+)`/g)].map(match => match[1]!))),
  }
}

/** Marks the messages below, so they are not taken for questions after a restart. */
export const thinkingId = 100
const small = (text: string, format: Format) => `-# ${format(clip(oneLine(text), 300))}`
/** What it is doing right now, small and grey. The same message is edited until the answer is there. */
export function thinkingNow(title: string, thoughts: Thought[], format: Format): { components: Part[] } {
  const last = thoughts.at(-1)
  const lines = [...thoughts.filter(thought => !thought.tool).slice(-3).map(thought => small(thought.text, format)), ...(last?.tool ? [`-# *${clip(oneLine(last.text), 100)}…*`] : [])]
  return { components: [{ type: ComponentType.TextDisplay, id: thinkingId, content: [`-# ${title}`, ...lines].join('\n') }] }
}
/** With the answer, it shrinks to one line. Whoever wants the rest clicks, and only they see it. */
export const thoughtFor = (conversation: string, message: Message, ms?: number): { components: Part[] } => ({ components: [{
  type: ComponentType.Section, id: thinkingId, components: [{ type: ComponentType.TextDisplay, content: `-# 💭 ${ms ? `${ms > 600_000 ? 'worked' : 'thought'} for ${lasted(ms)}` : 'thought about it'}` }],
  accessory: { type: ComponentType.Button, style: ButtonStyle.Secondary, label: 'show', custom_id: pack('thoughts', conversation, hash(message.id)) },
}] })
export function trail(thoughts: Thought[]): string {
  const lines: string[] = []
  let tools: string[] = []
  const flush = () => {
    if (tools.length) lines.push(`-# ${[...new Set(tools)].map(tool => { const times = tools.filter(other => other === tool).length; return times > 1 ? `${tool} ×${times}` : tool }).join(' · ')}`)
    tools = []
  }
  for (const thought of thoughts) if (thought.tool) tools.push(oneLine(thought.text)); else { flush(); lines.push(clip(hide(thought.text), 1200)) }
  flush()
  // The end is what led to the answer.
  while (lines.length > 1 && lines.join('\n').length > 1900) lines.shift()
  return clip(lines.join('\n'), 1900)
}

const field = (label: string, component: object, description?: string) => ({ type: ComponentType.Label, label: clip(label, 45), ...(description ? { description: clip(description, 100) } : {}), component })
const textInput = (id: string) => ({ type: ComponentType.TextInput, custom_id: id, style: TextInputStyle.Paragraph, required: true, max_length: 4000 })
export const textModal = (id: string, title: string, label: string) => ({ custom_id: id, title: clip(oneLine(title), 45), components: [field(label, textInput('0'))] })
export function formModal(id: string, ask: Ask) {
  if (layout(ask.questions) !== 'form') return textModal(id, ask.questions[0]!.text, 'your answer')
  return { custom_id: id, title: `${ask.questions.length} questions`, components: ask.questions.map((question, index) => {
    const custom_id = String(index)
    const count = question.options.length
    const component = !count || count > 25 ? textInput(custom_id)
      : count === 1 || count > 10 ? { type: ComponentType.StringSelect, custom_id, required: true, min_values: 1, max_values: question.multiple ? count : 1, options: choices(question) }
      : { type: question.multiple ? ComponentType.CheckboxGroup : ComponentType.RadioGroup, custom_id, required: true, options: choices(question) }
    return field(`${index + 1}. ${question.text}`, component, question.text.length > 42 ? question.text : undefined)
  }) }
}

/** Only letters and numbers count, so a change in how things are shown makes no difference. */
const bare = (text = '') => withoutPage(text).replace(/\]\([^)]*\)|<[@#t][^>]*>/g, '').replace(/[^\p{L}\p{N}]/gu, '')
/** The answer that something the bot said is, or is a part of. What it posts by itself is never cut, so that can be longer than a piece. */
export const answerIn = (messages: Message[], posted: string) => messages.findLast(message => bare(posted) && [message.text, ...pieces(message.text)].some(piece => bare(piece) === bare(posted)))
/** After a restart, what stands in the thread shows which answers were given. `posted` is what the bot said there, oldest first: the end of an answer, or a whole post of its own. */
export function caughtUp(messages: Message[], posted: string[]): Set<string> {
  let at = -1
  for (const text of posted) {
    const found = messages.findIndex((message, index) => index > at && [message.text, pieces(message.text).at(-1)].some(words => bare(words) === bare(text)))
    if (found >= 0) at = found
  }
  // When none of it is known anymore, only the newest answer can be new.
  return new Set(messages.slice(0, at < 0 && posted.length ? -1 : at + 1).map(message => message.id))
}
