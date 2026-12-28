import type { Person } from './agent.ts'

export const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text
export const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
/** A short name for a thread: the first line that says something. Discord shows markdown in a name as it is, so none of it stays. */
export function threadName(text: string, max = 50) {
  const plain = (line: string) => oneLine(line
    .replace(/^\s*(?:(?:#{1,6}|-#|>{1,3}|[-*+]|\d+\.)\s+)+/, '')
    // An agent may have cut its title in the middle of a link.
    .replace(/!?\[((?:\[[^\]]*\]|[^[\]])*)\]\((?:<[^>]*>?|[^)\s]*)\)?/g, '$1')
    .replace(/<(https?:[^>\s]*)>/g, '$1')
    .replace(/\*\*|~~|`/g, '')
    .replace(/\|\|(.+?)\|\|/g, '$1')
    .replace(/(?<![\p{L}\p{N}_*])(__|[*_])(?=\S)(.+?)(?<=\S)\1(?![\p{L}\p{N}_*])/gu, '$2')
    .replace(/^\s*\[(?=[^\]]*$)/, ''))
  const name = text.split('\n').filter(line => !/^\s*```\w*\s*$/.test(line)).map(plain).find(line => /[\p{L}\p{N}]/u.test(line)) ?? oneLine(text)
  if (name.length <= max) return name
  const cut = name.slice(0, max), space = cut.lastIndexOf(' ')
  return `${(space > max / 2 ? cut.slice(0, space) : cut.slice(0, max - 1)).replace(/[\uD800-\uDBFF]$|[\s,.:;-]+$/, '')}…`
}
export function lasted(ms: number) {
  const seconds = Math.max(1, Math.round(ms / 1000)), minutes = Math.floor(seconds / 60)
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`
}
/** A file's name comes from a stranger or a model, and an agent of your own may leave it out. This one can't ping anyone, break a message or leave a folder. */
export function fileName(name: string | undefined, max = 80) {
  const clean = [...String(name ?? '').normalize('NFC').split(/[\\/]/).at(-1)!.replace(/[^\p{L}\p{M}\p{N} ._()-]+/gu, '_').replace(/ +/g, ' ').replace(/^[ .]+|[ .]+$/g, '')]
  if (clean.length <= max) return clean.join('') || 'file'
  const end = clean.join('').match(/\.\w{1,8}$/)?.[0] ?? ''
  return clean.slice(0, max - end.length).join('') + end
}

const secrets = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[a-z]|lsv2|glpat|wk)[-_][\w-]{16,}|\bAKIA[A-Z0-9]{16}\b|(?<=\bBearer )[\w.~+/-]{16,}/g
export const hide = (text: string) => text.replace(secrets, '[hidden]')

export type Format = (text: string) => string
/** Turns names such as APP-12 or web#34 into links. Code blocks, addresses and existing links stay as they are. */
function linker(rules: Record<string, string>): Format {
  const kinds = Object.entries(rules).map(([pattern, url]) => ({ whole: new RegExp(`^(?:${pattern})$`), url }))
  if (!kinds.length) return text => text
  const names = new RegExp(`\`\`\`[\\s\\S]*?(?:\`\`\`|$)|\`[^\`\\n]+\`|\\[[^\\]\\n]*\\]\\([^)\\s]*\\)|https?://\\S+|(?<![\\w/#-])(?:${Object.keys(rules).join('|')})(?!\\w)`, 'g')
  return text => text.replace(names, found => {
    const name = found.replace(/^`(.*)`$/, '$1')
    const kind = kinds.find(kind => kind.whole.test(name))
    return kind ? `[${found}](${name.replace(kind.whole, kind.url)})` : found
  })
}

const table = /^[ \t]*\S.*\|.*\n[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*(?:\n.*\|.*)*/gm
const cells = (line: string) => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'))
/** Discord has no tables. A small one becomes a code block. A wide one, or one with links, becomes a list. */
function untable(found: string, link: Format) {
  const [head = [], , ...rows] = found.split('\n').map(cells)
  const bare = (cell = '') => cell.replace(/\*\*|`/g, '')
  const widths = head.map((_, column) => Math.max(...[head, ...rows].map(row => bare(row[column]).length)))
  if (link(found) === found && !/\]\(|https?:/.test(found) && widths.reduce((sum, width) => sum + width + 2, 0) <= 58) {
    const line = (row: string[]) => widths.map((width, column) => bare(row[column]).padEnd(width)).join('  ').trimEnd()
    return ['```', line(head), widths.map(width => '─'.repeat(width)).join('  '), ...rows.map(line), '```'].join('\n')
  }
  return rows.map(([first = '', ...rest]) => {
    const more = rest.flatMap((cell, index) => cell ? [rest.length > 1 ? `${bare(head[index + 1])}: ${cell}` : cell] : [])
    return `- **${bare(first)}**${more.length ? `${rest.length > 1 ? ' · ' : ': '}${more.join(' · ')}` : ''}`
  }).join('\n')
}

/** Markdown the way models write it, turned into what discord can show. Nothing inside code changes. */
export function toDiscord(people: () => Person[], links: Record<string, string>): Format {
  const link = linker(links)
  const outside = (code: RegExp, change: Format): Format => text => text.split(code).map((part, index) => index % 2 ? part : change(part)).join('')
  const shapes = outside(/(```[\s\S]*?(?:```|$))/, part => part
    .replace(table, found => untable(found, link))
    .replace(/^ {0,3}(#{1,6}) +(.+?) *#*$/gm, (_, marks: string, title: string) => marks.length < 3 ? `${marks}# ${title}` : `**${title.replaceAll('**', '')}**`)
    // A bold title that starts with a number reads as a list to discord, which puts a second gap under it.
    .replace(/^( *\*\*\d+)\.(?= )/gm, '$1\\.')
    .replace(/^ {0,3}(?:-{3,}|\*{3,}|_{3,}) *$/gm, '')
    .replace(/^( *)[-*+] \[([ x])\] /gim, (_, space: string, done: string) => `${space}- ${done === ' ' ? '☐' : '☑'} `)
    .replace(/<br *\/?>/gi, '\n')
    .replace(/\n{3,}/g, '\n\n'))
  const names = outside(/(```[\s\S]*?(?:```|$)|`[^`\n]+`)/, part => part
    .replace(/!\[([^\]]*)\]\((\S+?)\)/g, (_, title: string, url: string) => `[${title || 'picture'}](${url})`)
    // Everyone sees these in their own time zone.
    .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)/g, time => Number.isNaN(Date.parse(time)) ? time : `<t:${Math.floor(Date.parse(time) / 1000)}:f>`)
    .replace(/(?<![\p{L}\w./@<-])@([\p{L}\w-]+(?:\.[\p{L}\w-]+)*)/gu, (found, name: string) => { const person = people().find(person => person.name.toLowerCase() === name.toLowerCase()); return person ? `<@${person.id}>` : found }))
  return text => link(names(shapes(hide(text)))).trim()
}

/** Only tags, emoji and punctuation: someone is called or cheered at, and nothing is said. */
export function wordless(text: string) {
  const rest = text.replace(/<(?:@[!&]?|a?:\w+:)\d+>|@everyone|@here/g, '')
  return !/[\p{L}\p{N}]/u.test(rest) && (rest !== text || /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(rest))
}

/** What someone wrote in discord, with names in place of discord's numbers. */
export const fromDiscord = (text: string, person: (id: string) => string | undefined, channel: (id: string) => string | undefined) => text
  .replace(/<@!?(\d+)>/g, (found, id: string) => { const name = person(id); return name ? `@${name}` : found })
  .replace(/<#(\d+)>/g, (found, id: string) => { const name = channel(id); return name ? `#${name}` : found })
  .replace(/<a?(:\w+:)\d+>/g, '$1')
  .replace(/<t:(-?\d+)(?::\w)?>/g, (_, seconds: string) => new Date(Number(seconds) * 1000).toISOString())
  .trim()

/** Cuts a message into pieces discord accepts, and keeps code blocks whole across the cuts. */
export function pieces(text: string, max = 1900): string[] {
  const result: string[] = []
  let rest = hide(text).trim()
  while (rest) {
    let end = rest.length
    if (end > max) end = ['\n\n', '\n', ' '].map(gap => rest.lastIndexOf(gap, max)).find(position => position > max / 2) ?? max
    // Never cut an emoji in half.
    if (end < rest.length && /[\uD800-\uDBFF]/.test(rest[end - 1]!)) end--
    let piece = rest.slice(0, end)
    const paragraph = rest.startsWith('\n\n', end)
    rest = rest.slice(end).trimStart()
    const fences = piece.match(/^```\w*/gm) ?? []
    if (rest && fences.length % 2) { piece += '\n```'; rest = `${fences.at(-1)}\n${rest}` }
    // Discord shows no gap between two messages in a row, and drops an empty first line unless something is on it.
    else if (rest && paragraph) rest = `_ _\n${rest}`
    result.push(piece)
  }
  return result
}
