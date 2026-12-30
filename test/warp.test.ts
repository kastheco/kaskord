import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DiscordBot } from '../src/bot.ts'
import { readConfig } from '../src/config.ts'
import { attach, channel, FakeDiscord, guild, me, pdf, png, until, helpers, role, role2 } from './discord.ts'

const mia = { id: '200000000000000001', username: 'mia', global_name: 'mia', discriminator: '0', avatar: null }
const ben = { ...mia, id: '200000000000000002', username: 'ben', global_name: 'ben' }
const ana = { ...mia, id: '200000000000000077', username: 'ana', global_name: 'ana' }
type Any = Record<string, any>
/** A factory with one task, answering in the shapes of warp's published api. */
class FakeWarp {
  task: Any = { uid: 'task-1', run_id: 'run-1', title: 'fix the link', stage: 'TRIAGE', blueprint_stage: null, current_run: { run_id: 'run-1', state: 'INPROGRESS' }, outputs: [] }
  inbox: Any[] = []
  talk: Any[] = []
  posts: { path: string; key: string; body: Any }[] = []
  down = false
  /** What came along with a download. */
  keys: (string | undefined)[] = []
  rounds = 0
  /** How the run ended, when it broke. */
  ended: Any = {}
  private clock = Date.now()
  server: Server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const path = req.url!.split('?')[0]!
    const send = (body: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (this.down) return send({}, 400)
    if (req.method === 'POST') {
      const body = JSON.parse(raw)
      this.posts.push({ path, key: req.headers.authorization!.slice(7), body })
      if (path.endsWith('/runs') || path.endsWith('/followups')) this.hears(body.prompt ?? body.message)
      if (path.endsWith('/cancel')) this.task.stage = 'CANCELLED'
      return send(path.endsWith('/runs') ? { run_id: 'run-1' } : {})
    }
    if (path === '/factory-inbox') { this.rounds++; return send({ items: this.inbox, page_info: { has_next_page: false } }) }
    if (path === '/agent/runs') {
      const query = new URL(req.url!, 'http://x').searchParams
      const made = this.posts.some(post => post.body.ticket_ref === `${query.get('metadata[ticket_source]')}:${query.get('metadata[ticket_id]')}`)
      return send({ runs: made ? [{ run_id: 'worker-1', root_run_id: 'run-1' }] : [] })
    }
    if (path.endsWith('/task-by-run')) return send(this.task)
    const artifact = path.match(/^\/agent\/artifacts\/(\w+)$/)?.[1]
    if (artifact) return send({ artifact_uid: artifact, data: { download_url: `http://${req.headers.host}/storage/${artifact}?signature=x` } })
    if (path.startsWith('/storage/')) { this.keys.push(req.headers.authorization); return void res.end(`content of ${path.slice(9)}`) }
    if (path.endsWith('/conversation')) return send({ steps: [{ id: 's', messages: this.talk }] })
    if (path === '/agent/runs/run-1') return send({ run_id: 'run-1', state: this.task.current_run.state, ...this.ended })
    return send({}, 404)
  })
  private time() { return new Date(this.clock += 1000).toISOString() }
  /** People and the factory's own automation both write to it like this. */
  hears(text: string) { this.talk.push({ role: 'user', timestamp: this.time(), content: [{ type: 'text', text }] }); this.task.current_run.state = 'INPROGRESS' }
  says(text: string) { this.talk.push({ role: 'assistant', timestamp: this.time(), content: [{ type: 'text', text, message_id: `m${this.talk.length}` }] }) }
  does(name: string, input: Any = {}) {
    this.talk.push({ role: 'assistant', timestamp: this.time(), content: [{ type: 'action', id: 'a', category: 'integration', name, input }] })
    this.talk.push({ role: 'tool', timestamp: this.time(), content: [{ type: 'action_result', action_id: 'a', name, output: {} }] })
  }
  asks(extra: Any) {
    this.does('call_integration_tool', { name: 'declare_current_task_needs_input', args: {} })
    this.inbox = [{ notification_uid: `note-${this.talk.length}`, factory_task_uid: 'task-1', created_at: this.time(), kind: 'question', title: 'Question', task: { run_id: 'run-1' }, ...extra }]
  }
  /** One of its workers uploaded something. Warp lists the newest first. */
  makes(artifact_type: string, data: Any) { this.task.outputs.unshift({ artifact_type, created_at: this.time(), data }) }
  /** Says its last words and goes idle. */
  rests(text?: string) { if (text) this.says(text); this.task.current_run.state = 'SUCCEEDED' }
  /** The run breaks off. Warp also puts that in the inbox, and leaves it there. */
  breaks(error_code = 'agent_stream_failure', updated_at = new Date().toISOString()) {
    this.ended = { updated_at, status_message: { message: 'connection reset by peer', error_code } }
    this.inbox = [{ notification_uid: `note-${this.talk.length}`, factory_task_uid: 'task-1', created_at: this.time(), kind: 'failed', title: 'fix the link', description: 'connection reset by peer', task: { run_id: 'run-1' } }]
    this.task.current_run.state = 'ERROR'
  }
}

let warp: FakeWarp, discord: FakeDiscord, bot: DiscordBot
const launch = async (channels = `["${channel}"]`, decide = '', more = '') => {
  const config = (await readConfig(`
${decide}
bots:
  builder:
    token: x
    channels: ${channels}
    people: { mia: "${mia.id}", ben: "${ben.id}", ana: "${ana.id}" }
    owner: mia
    links: { 'APP-\\d+': 'https://linear.app/acme/issue/$&', '(web)#(\\d+)': 'https://github.com/acme/$1/pull/$2' }
    agent: { warp: { factory: f1, key: factory-key, owner_key: mia-key, owner_key_for: [ana], url: "http://127.0.0.1:${(warp.server.address() as AddressInfo).port}" } }
${more}
`, {}))[0]!
  // The real pace is 10 and 15 seconds. The behaviour is the same.
  Object.assign(config.agent, { every: 100, settle: 100 })
  Object.defineProperty(config.agent, 'items', { value: () => { delete (config.agent as Any).inbox; return Object.getPrototypeOf(config.agent).items.call(config.agent) } })
  bot = new DiscordBot(config, { rest: { api: discord.api } })
  // For a while after a start, it waits for another copy. The behaviour is the same with a shorter wait.
  Object.assign(bot, { patience: 500 })
  await bot.start()
}
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  discord = new FakeDiscord(); warp = new FakeWarp()
  await discord.listen()
  await new Promise<void>(resolve => warp.server.listen(0, '127.0.0.1', resolve))
  await launch()
})
afterEach(async () => { await bot.stop(); await discord.close(); warp.server.closeAllConnections(); warp.server.close() })
const ask = async (text: string, from = mia) => {
  const { id } = discord.say(from, channel, `<@${me}> ${text}`)
  await until('eyes', () => discord.marks(id) === '👀')
  await until('the run', () => warp.posts.length)
  return id as string
}
const find = (thread: string, text: string | RegExp) => until(`"${text}"`, () => discord.in(thread).findLast(message => discord.text(message).match(text)))
const pause = (ms = 500) => new Promise(resolve => setTimeout(resolve, ms))
const link = '-# [view the run in warp](https://platform.warp.dev/f1/runs/run-1)'
/** Most tests are about what happens in the thread, so there has to be one. */
const begin = async () => { const thread = await ask('fix the link'); warp.rests('on it.'); await find(thread, /on it/); return thread }

it('only reacts until the answer is there, then opens the thread with it', async () => {
  const thread = await ask("what's running?")
  warp.says("i'll check the board.")
  warp.does('run_command')
  warp.does('call_integration_tool', { name: 'list_tasks' })
  warp.says('the board only shows stages, so i look at the runs.')
  warp.does('run_command')
  await pause()
  expect(discord.threads).toHaveLength(0)
  expect(discord.typing.size).toBe(0)
  warp.asks({ kind: 'answer_question', title: 'Answer' })
  warp.rests('nothing is running.')
  await until('done', () => discord.marks(thread) === '✅')
  expect(discord.said(thread)).toEqual([`nothing is running.\n${link}`])
  expect(discord.text(discord.in(thread)[0]!)).toMatch(/^-# 💭 thought for \d+s$/)
  discord.click(ben, discord.thinking(thread)!, 'show')
  const steps = await until('the steps', () => discord.private.find(message => /check the board/.test(message.content ?? '')))
  expect(steps.content).toBe("i'll check the board.\n-# run a command · list tasks\nthe board only shows stages, so i look at the runs.\n-# run a command")
})

it('hears everything in the thread, thinks out loud in one message, and replies', async () => {
  const thread = await begin()
  const question = discord.say(ben, thread, 'and APP-12?')
  await until('the follow-up', () => warp.posts.length === 2)
  expect(discord.marks(question.id)).toBe('👀')
  expect(warp.posts[1]).toMatchObject({ path: '/agent/runs/run-1/followups', key: 'factory-key', body: { message: expect.stringMatching(/^and APP-12\?\n\n— ben, in discord/) } })
  warp.says('reading APP-12.')
  warp.does('read_files')
  const block = await until('what it is doing', () => discord.thinking(thread))
  await until('the first step', () => discord.text(block).match(/^-# 💭 thinking, started <t:\d+:R>\n-# reading \[APP-12\]\(https:\/\/linear\.app\/acme\/issue\/APP-12\)\.\n-# \*read files…\*$/))
  warp.says('now the pull request.')
  warp.does('pull_request_read')
  await until('the second step', () => /now the pull request\.\n-# \*read a pull request…\*$/.test(discord.text(block)))
  warp.rests('it is in web#7.')
  const answer = await find(thread, /it is in/)
  expect(answer.content).toBe('it is in [web#7](https://github.com/acme/web/pull/7).')
  expect(answer.message_reference.message_id).toBe(question.id)
  expect(discord.text(block)).toMatch(/^-# 💭 thought for \d+s$/)
  expect(discord.said(thread)).toEqual([`on it.\n${link}`, answer.content])
  await until('the eyes are gone', () => discord.marks(question.id) === '')
})

it('takes pictures with the first message, and only words after that', async () => {
  const picture = attach('page.png', png, 'image/png')
  const { id: thread } = discord.say(mia, channel, `<@${me}> build this`, { attachments: [picture, attach('spec.pdf', pdf(), 'application/pdf'), attach('notes.md', 'be quick', 'text/markdown')] })
  const { body } = await until('the run', () => warp.posts[0])
  expect(body.attachments).toEqual([{ file_name: 'page.png', mime_type: 'image/png', data: png.toString('base64') }])
  expect(body.prompt).toMatch(/^<file name="notes\.md">\nbe quick\n<\/file>\n\nbuild this\n\n\(something else was attached, but it didn't get through\.\)\n\n— mia \(owner\), in discord:/)
  expect(body.title).toBe('build this')
  warp.rests('on it.')
  await find(thread, /on it/)
  await find(thread, /i left out `spec\.pdf`\. a factory only takes pictures, and text up to 100 KB/)
  discord.say(ben, thread, 'one more', { attachments: [picture, attach('more.txt', 'and nice')] })
  await find(thread, /i left out `page\.png`\. a factory only takes pictures with the first message/)
  const { body: later } = await until('the message', () => warp.posts[1])
  expect(later.message).toContain('and nice')
  expect(later.message).toContain('something else was attached')
})

it('posts what its workers uploaded, with the answer that comes next', async () => {
  const thread = await begin()
  discord.say(mia, thread, 'show me')
  await until('it arrived', () => warp.posts.length === 2)
  warp.makes('SCREENSHOT', { artifact_uid: 'shot', mime_type: 'image/png' })
  warp.makes('FILE', { artifact_uid: 'film', filepath: 'out/film.mp4', filename: 'film.mp4', mime_type: 'video/mp4', size_bytes: 15 })
  warp.makes('PULL_REQUEST', { url: 'https://github.com/acme/web/pull/1' })
  warp.rests('this is how it looks.')
  await find(thread, /this is how it looks/)
  await until('the files', () => discord.files(thread).length)
  expect(discord.files(thread)).toEqual([{ 'screenshot.png': 'content of shot', 'film.mp4': 'content of film' }])
  // The address is signed, and where it leads is not the api.
  expect(warp.keys).toEqual([undefined, undefined])
  await bot.stop(); await launch(); await pause()
  expect(discord.files(thread)).toHaveLength(1)
})

it('says what stage long work is in, and keeps its automation to itself', async () => {
  const thread = await begin()
  warp.task.blueprint_stage = 'change/work/implement'
  const block = await until('the stage', () => discord.thinking(thread))
  expect(discord.text(block)).toMatch(/^-# building, started <t:\d+:R>$/)
  discord.command(ben, 'builder')
  await until('the list', () => discord.private.some(message => /working on\*\*\n.*, building/.test(message.content)))
  warp.hears('### review, no findings')
  warp.does('pull_request_read')
  warp.rests('no message sent. the checks are still running.')
  await pause()
  expect(discord.said(thread)).toEqual([`on it.\n${link}`])
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 700_000)
  warp.hears('### merged')
  warp.does('call_integration_tool', { name: 'complete_task' })
  warp.task.stage = 'COMPLETE'
  warp.rests('it is live.')
  const last = await find(thread, /it is live/)
  expect([last.flags & 4096, last.allowed_mentions.users]).toEqual([0, [mia.id]])
  await until('done', () => discord.marks(thread) === '✅')
  expect(discord.said(thread)).toEqual([`on it.\n${link}`, `it is live.\n<@${mia.id}>`])
  expect(discord.thinking(thread)).toBeUndefined()
  vi.mocked(Date.now).mockRestore()
})

it('asks an open question in its own words, and pings', async () => {
  const thread = await ask('fix the link')
  warp.asks({})
  warp.rests('which link do you mean?')
  const question = await find(thread, /which link/)
  expect(question.allowed_mentions.users).toEqual([mia.id])
  await until('waiting', () => discord.marks(thread) === '❓')
  expect(discord.said(thread)).toHaveLength(1)
  discord.say(mia, thread, 'the one on offers')
  await until('the answer', () => warp.posts[1]?.body.message.startsWith('the one on offers'))
})

it("uses the owner's key only for the owner and whoever may decide for them", async () => {
  const thread = await begin()
  discord.say(ben, thread, 'also the footer')
  discord.say(mia, thread, 'and the header')
  await until('both follow-ups', () => warp.posts.length === 3)
  discord.say(ana, thread, 'ship it')
  await until('the last one', () => warp.posts.length === 4)
  expect(warp.posts.map(post => [post.path, post.key])).toEqual([['/factory/f1/runs', 'mia-key'], ['/agent/runs/run-1/followups', 'factory-key'], ['/agent/runs/run-1/followups', 'mia-key'], ['/agent/runs/run-1/followups', 'mia-key']])
  expect(warp.posts[3]!.body.message).toMatch(/^ship it\n\n— ana, in discord: /)
})

it('shows names instead of numbers, and what a reply is about', async () => {
  const thread = await begin()
  const first = await find(thread, /on it/)
  discord.say(mia, thread, `ask <@${ben.id}> first`, { message_reference: { message_id: first.id, channel_id: thread, guild_id: '100000000000000001' } })
  const post = await until('the follow-up', () => warp.posts[1])
  expect(post.body.message).toMatch(/^> you: on it\.\n\nask @ben first\n\n— mia \(owner\)/)
  warp.rests('@ben, is that right?')
  const answer = await find(thread, /is that right/)
  expect([answer.content, answer.allowed_mentions.users]).toEqual([`<@${ben.id}>, is that right?`, [ben.id]])
})

it('sends an answer back in words, with the suggested option first', async () => {
  const thread = await ask('fix the link')
  warp.asks({ questions: [{ id: 'q1', question: 'which page?', type: 'single_select', options: ['home', 'offers'], recommended_option_index: 1 }] })
  await pause()
  // The words that explain the question come first.
  expect(discord.threads).toHaveLength(0)
  warp.rests('there are two broken pages.')
  const card = await find(thread, /which page/)
  expect(discord.said(thread)[0]).toBe(`there are two broken pages.\n${link}`)
  expect(discord.buttons(card).map(button => button.label)).toEqual(['offers', 'home', 'something else'])
  discord.click(ben, card, 'offers')
  const post = await until('the answer', () => warp.posts[1])
  expect(post.key).toBe('factory-key')
  expect(post.body.message).toMatch(/^Answers to agent questions:\n1\. Q: which page\?\n   A: offers\n\n— ben, in discord/)
  await until('the answer shows', () => /\n-# ben: offers$/.test(discord.text(card)))
})

it('keeps a question open when someone only tags someone else, or sends an emoji', async () => {
  const thread = await ask('fix the link')
  warp.asks({ questions: [{ id: 'q1', question: 'which page?', type: 'single_select', options: ['home', 'offers'] }] })
  warp.rests()
  const card = await find(thread, /which page/)
  const quiet = [discord.say(mia, thread, `<@${ben.id}>`), discord.say(ben, thread, '👀'), discord.answer(ben, card, `<@${mia.id}> ^`)]
  await pause()
  expect([warp.posts.length, quiet.map(message => discord.marks(message.id))]).toEqual([1, ['', '', '']])
  expect(discord.buttons(card).some(button => button.disabled)).toBe(false)
  discord.say(ben, thread, 'offers')
  const post = await until('the answer', () => warp.posts[1])
  expect(post.body.message).toContain('A: offers\n\n— ben')
})

it('collects several questions in one form and one message', async () => {
  const thread = await ask('fix the link')
  warp.asks({ questions: [
    { id: 'a', question: 'which pages?', type: 'multi_select', options: ['home', 'offers', 'help'] },
    { id: 'b', question: 'what should it say?', type: 'single_select', options: [] },
  ] })
  warp.rests()
  const card = await find(thread, /which pages/)
  discord.click(mia, card, 'answer')
  await until('a form', () => discord.modal)
  discord.submit(mia, card, [['0', '2'], 'say hi'])
  const post = await until('the answer', () => warp.posts[1])
  expect(post.body.message).toContain('1. Q: which pages?\n   A: home, help\n2. Q: what should it say?\n   A: say hi')
  await until('the answers show', () => /\n-# mia: home, help · say hi$/.test(discord.text(card)))
})

it('marks a question as taken care of when it was answered in warp', async () => {
  const thread = await ask('fix the link')
  warp.asks({ questions: [{ id: 'q1', question: 'which page?', type: 'single_select', options: ['home', 'offers'] }] })
  warp.rests()
  const card = await find(thread, /which page/)
  warp.inbox = []
  await until('the question is over', () => discord.text(card).includes('already taken care of'))
})

it('stops the work when someone says stop, also before there is a thread', async () => {
  const request = await ask('fix the link')
  discord.say(mia, channel, `<@${me}> stop`, { message_reference: { message_id: request, channel_id: channel, guild_id: '100000000000000001' } })
  await find(channel, /^stopped\.$/)
  expect(warp.posts.slice(1).map(post => [post.path, post.key])).toEqual([['/factory/f1/tasks/task-1/cancel', 'mia-key']])
  await until('it is over', () => discord.marks(request) === '✅')
  expect(discord.threads).toHaveLength(0)
})

it('finds its work again after a restart, without repeating itself', async () => {
  const thread = await begin()
  await bot.stop()
  warp.hears('something new\n\n— mia (owner), in discord: https://discord.com/channels/1/2/3')
  warp.rests('found it.')
  await launch()
  await find(thread, /found it/)
  discord.say(ben, thread, 'also the footer')
  await until('the follow-up', () => warp.posts.some(post => post.path === '/agent/runs/run-1/followups'))
  expect(discord.said(thread)).toEqual([`on it.\n${link}`, 'found it.'])
})

it('corrects the reaction on a request that ended while it was away', async () => {
  const thread = await begin()
  await bot.stop()
  discord.reactions.set(thread, new Set(['❓']))
  warp.task.stage = 'COMPLETE'
  await launch()
  await until('the reaction is right again', () => discord.marks(thread) === '✅')
})

it('answers a request it had only reacted to before a restart', async () => {
  const thread = await ask('fix the link')
  await bot.stop()
  warp.rests('done already.')
  await launch()
  await find(thread, /done already/)
  expect(discord.threads.map(other => other.name)).toEqual(['fix the link'])
})

it('drops a request that was deleted before the answer came', async () => {
  const request = await ask('fix the link')
  discord.erase(channel, request)
  warp.asks({ kind: 'pr_review', title: 'review', artifacts: [{ url: 'https://github.com/a/b/pull/1' }] })
  warp.rests('here you go.')
  await pause()
  expect(discord.threads).toHaveLength(0)
  expect(discord.in(channel)).toHaveLength(0)
})

it('waits for the factory after a restart, instead of opening a second thread', async () => {
  const thread = await ask('fix the link')
  warp.asks({ questions: [{ id: 'q1', question: 'which page?', type: 'single_select', options: ['home', 'offers'] }] })
  warp.rests()
  await find(thread, /which page/)
  await bot.stop()
  warp.down = true
  await launch()
  discord.say(mia, thread, 'hello?')
  await find(thread, /i lost my connection/)
  warp.down = false
  const before = warp.rounds
  await until('a few checks', () => warp.rounds > before + 3)
  expect(discord.threads).toHaveLength(1)
  const questions = discord.in(thread).filter(message => /which page/.test(discord.text(message)))
  expect(questions).toHaveLength(1)
  discord.click(mia, questions[0]!, 'home')
  await until('the answer', () => warp.posts[1]?.body.message.includes('A: home'))
})

it('links the run under the first thing it says, and only there', async () => {
  const thread = await ask('fix the link')
  warp.asks({ questions: [{ id: 'q1', question: 'which page?', type: 'single_select', options: ['home', 'offers'] }] })
  warp.rests('there are two.')
  await find(thread, /which page/)
  expect(discord.said(thread)[0]).toBe(`there are two.\n${link}`)
  expect(discord.said(thread).filter(text => text.includes(link))).toHaveLength(1)
  await bot.stop()
  await launch()
  warp.inbox = []
  discord.say(mia, thread, 'home')
  await until('the reply', () => warp.posts.length > 1)
  warp.rests('fixed it.')
  await find(thread, /fixed it/)
  expect(discord.said(thread).filter(text => text.includes('there are two.'))).toHaveLength(1)
  expect(discord.said(thread).filter(text => text.includes(link))).toHaveLength(1)
})

it('links the run when a question or a failure comes first', async () => {
  const thread = await ask('fix the link')
  warp.asks({ kind: 'pr_review', title: 'review', description: 'the link is fixed.', artifacts: [{ url: 'https://github.com/a/b/pull/1', title: 'fix the link' }] })
  warp.rests()
  expect(discord.text(await find(thread, /ready to review/))).toMatch(/the link is fixed\.\n-# \[view the run in warp\]/)
})

it('opens a thread for work that started elsewhere, and still knows it after a restart', async () => {
  warp.hears('build APP-12')
  warp.rests('a lot of old talk')
  warp.hears('### review, no findings')
  warp.asks({ kind: 'pr_review', title: 'review', description: 'the link is fixed.', artifacts: [{ url: 'https://github.com/a/b/pull/1', title: 'fix the link' }] })
  warp.rests('please review this.')
  const thread = (await until('a thread', () => discord.threads[0])).id as string
  const card = await find(thread, /ready to review/)
  expect(discord.buttons(card).map(button => button.label)).toEqual(['pull request 1'])
  expect(discord.said(thread)).toEqual(['please review this.', `<@${mia.id}> this is ready to review.\nthe link is fixed.`])
  expect(discord.in(channel).at(-1)!.content).toBe('[fix the link](https://platform.warp.dev/f1/runs/run-1)')
  await bot.stop()
  await launch()
  const before = warp.rounds
  await until('a few checks', () => warp.rounds > before + 3)
  expect(discord.threads).toHaveLength(1)
  expect(discord.said(thread)).toHaveLength(2)
  discord.say(ben, thread, 'does it work on phones?')
  await until('the question', () => warp.posts[0]?.body.message.startsWith('does it work on phones?'))
})

it('stops asking for a review once the pull request is merged, even when warp keeps the item', async () => {
  const url = 'https://github.com/a/b/pull/1'
  const thread = await ask('fix the link')
  warp.task.outputs = [{ artifact_type: 'PULL_REQUEST', data: { url, status: 'open' } }]
  warp.asks({ kind: 'pr_review', title: 'review', artifacts: [{ url, title: 'fix the link' }] })
  warp.rests()
  await find(thread, /ready to review/)
  await until('the review counts', () => discord.marks(thread) === '❓')
  warp.task.outputs[0].data.status = 'merged'
  await until('done', () => discord.marks(thread) === '✅')
  // Its last words come a little later.
  warp.hears('### merged')
  warp.does('call_integration_tool', { name: 'complete_task' })
  warp.rests('it is live.')
  await find(thread, /it is live/)
})

it('opens no thread for a review that is already over', async () => {
  const url = 'https://github.com/a/b/pull/1'
  warp.task.outputs = [{ artifact_type: 'PULL_REQUEST', data: { url, status: 'merged' } }]
  warp.asks({ kind: 'pr_review', title: 'review', artifacts: [{ url }] })
  warp.rests()
  const before = warp.rounds
  await until('a few checks', () => warp.rounds > before + 3)
  expect(discord.threads).toHaveLength(0)
})

it('shows why work is stuck, and trusts the run over an old finish', async () => {
  warp.task.stage = 'COMPLETE'
  const thread = await ask('fix the link')
  await pause()
  expect(discord.marks(thread)).toBe('👀')
  warp.asks({ kind: 'blocked', title: 'fix the link', description: 'the login is missing.' })
  warp.rests()
  expect(discord.text(await find(thread, /i'm stuck/))).toContain('the login is missing.')
  await until('a warning', () => discord.marks(thread) === '⚠️')
  expect(discord.said(thread)).toHaveLength(1)
})

it('shows how far it got when the run breaks', async () => {
  const thread = await ask('fix the link')
  warp.says('opening the page.')
  warp.does('read_files')
  warp.task.current_run.state = 'FAILED'
  await find(thread, /i got stuck/)
  expect(discord.text(discord.in(thread)[0]!)).toMatch(/^-# 💭 stopped after \d+s\n-# opening the page\.\n-# \*read files…\*$/)
})

describe('when the connection to the model drops', () => {
  const wakes = () => warp.posts.filter(post => /connection dropped/.test(post.body.message ?? ''))
  const checks = async () => { const before = warp.rounds; await until('a few checks', () => warp.rounds > before + 3) }

  it('wakes the run by itself, and people only get the answer', async () => {
    const thread = await ask('fix the link')
    warp.says('opening the page.')
    warp.does('read_files')
    warp.breaks()
    await until('the wake', () => wakes().length)
    expect(wakes()).toMatchObject([{ path: '/agent/runs/run-1/followups', key: 'factory-key' }])
    await checks()
    expect(discord.marks(thread)).toBe('👀')
    warp.does('edit_files')
    warp.task.stage = 'COMPLETE'
    warp.rests('the link is fixed.')
    await until('done', () => discord.marks(thread) === '✅')
    await checks()
    expect(discord.said(thread)).toEqual([`the link is fixed.\n${link}`])
    expect(wakes()).toHaveLength(1)
  })

  it('says it got stuck when it drops again, also after a restart, and tries again after the next message', async () => {
    const thread = await begin()
    discord.say(ben, thread, 'and the footer?')
    await until('the follow-up', () => warp.posts.length === 2)
    warp.breaks()
    await until('the wake', () => wakes().length === 1)
    await checks()
    warp.breaks()
    await until('a warning', () => discord.marks(thread) === '⚠️')
    await find(thread, /i'm stuck/)
    await bot.stop()
    await launch()
    await checks()
    expect(wakes()).toHaveLength(1)
    discord.say(ben, thread, 'try again')
    await until('the next follow-up', () => warp.posts.at(-1)!.body.message.startsWith('try again'))
    warp.breaks()
    await until('the next wake', () => wakes().length === 2)
  })

  it.each([
    ['an old failure', () => warp.breaks(undefined, new Date(Date.now() - 3_600_000).toISOString())],
    ['another reason', () => warp.breaks('out_of_credits')],
    ['work that someone stopped', () => { warp.task.stage = 'CANCELLED'; warp.breaks() }],
  ])('leaves %s alone', async (_, happens) => {
    const thread = await ask('fix the link')
    happens()
    await until('a warning', () => discord.marks(thread) === '⚠️')
    await checks()
    expect(wakes()).toHaveLength(0)
  })
})

it('says which setting is missing when discord turns it away', async () => {
  discord.refuse = true
  const config = (await readConfig(`bots: { builder: { token: x, channels: ["${channel}"], people: { mia: "${mia.id}" }, owner: mia, agent: { warp: { factory: f, key: k } } } }`, {}))[0]!
  await expect(new DiscordBot(config, { rest: { api: discord.api } }).start()).rejects.toThrow("builder can't sign in to discord: turn on message content intent")
})

it('never claims work started when it cannot tell', async () => {
  warp.down = true
  const request = discord.say(mia, channel, `<@${me}> fix the link`)
  const note = await find(channel, /can't tell if this started/)
  expect(note.message_reference.message_id).toBe(request.id)
  expect([warp.posts.length, discord.threads.length]).toEqual([0, 0])
})

describe('called into a channel where it does not work', () => {
  const ideas = '100000000000000005', other = { ...mia, id: '200000000000000007', username: 'ideas', global_name: 'ideas', bot: true }
  const rules = 'inside_threads: true, hear_bots: true'
  const visit = async (policy: string) => {
    await bot.stop()
    discord.channels.set(ideas, { id: ideas, type: 0, guild_id: guild, name: 'ideas', position: 1, permission_overwrites: [] })
    await launch(`["${channel}", { id: "${ideas}", ${policy} }]`)
  }
  /** Another bot posted an idea, and people talked about it in a thread under it. */
  const talk = () => {
    const post = discord.say(other, ideas, 'move the line to 50 cents')
    const thread = discord.branch(mia, post, ideas)
    discord.say(ben, thread, 'why not 40?')
    discord.say(other, thread, 'because days at 40 still lose money')
    return thread
  }
  const call = (from: Any, where: string, text: string) => discord.say(from, where, `<@${me}> ${text}`)
  const started = () => warp.posts.filter(post => post.path.endsWith('/runs'))

  it('opens its own thread where the config says, with the whole discussion, and leaves a link', async () => {
    await visit(`${rules}, open_in: "${channel}"`)
    const thread = talk()
    const request = call(ben, thread, 'do that')
    const start = await until('its own message', () => discord.in(channel).at(-1))
    expect(start.content).toBe(`[do that](https://discord.com/channels/${guild}/${thread}/${request.id})\n-# asked by ben`)
    const [run] = await until('the run', () => started().length ? started() : undefined)
    expect(run!.body.ticket_ref).toBe(`discord:${start.id}`)
    expect(run!.body.prompt).toMatch(/^do that\n\nthis was asked in a discussion/)
    expect(run!.body.prompt).toContain('ideas: move the line to 50 cents\n\nben: why not 40?\n\nideas: because days at 40 still lose money')
    await until('the link', () => discord.in(thread).some(message => message.author.id === me && message.content.includes(`/${channel}/${start.id}`)))
    warp.rests('done, it is 50 now.')
    // Who asked is somewhere else, so they are pinged.
    expect(discord.text(await find(start.id, /it is 50 now/))).toContain(`<@${ben.id}>`)
    await until('the eyes are gone', () => discord.marks(request.id) === '')
    discord.say(ben, start.id, 'thanks, and 45?')
    await until('it hears more', () => warp.posts.some(post => post.path.endsWith('/followups') && post.body.message.includes('and 45?')))
    expect(started()).toHaveLength(1)
  })

  it('finds that work again after a restart', async () => {
    const policy = `${rules}, open_in: "${channel}"`
    await visit(policy)
    call(ben, talk(), 'do that')
    const start = await until('its own message', () => discord.in(channel).at(-1))
    await until('the run', () => started().length)
    await visit(policy)
    warp.rests('done while you were away.')
    await find(start.id, /done while you were away/)
    expect(started()).toHaveLength(1)
  })

  it('stays out of it without a tag, and a reply to its link starts nothing', async () => {
    await visit(`${rules}, open_in: "${channel}"`)
    const thread = talk()
    call(ben, thread, 'do that')
    const link = await until('the link', () => discord.in(thread).find(message => message.author.id === me))
    discord.answer(ben, link, 'great')
    discord.say(mia, thread, 'what else?')
    await pause()
    expect(started()).toHaveLength(1)
    expect(warp.posts).toHaveLength(1)
  })

  it('only does what the channel allows', async () => {
    await visit(`people: [mia], hear_bots: false, inside_threads: true`)
    const thread = talk()
    call(ben, thread, 'do that')
    await until('a polite no', () => discord.in(thread).some(message => message.content === 'ask mia to add you.'))
    expect(started()).toHaveLength(0)
    call(mia, thread, 'do that')
    // Without open_in, its thread goes in the same channel. Without hear_bots, it reads only people.
    const start = await until('its own message', () => discord.in(ideas).findLast(message => message.author.id === me))
    const [run] = await until('the run', () => started().length ? started() : undefined)
    expect(run!.body.ticket_ref).toBe(`discord:${start.id}`)
    expect(run!.body.prompt).toContain('ben: why not 40?')
    expect(run!.body.prompt).not.toContain('50 cents')
  })

  it('asks for a tag in the channel when it may not be called into threads', async () => {
    await visit('hear_bots: true')
    const thread = talk()
    call(mia, thread, 'do that')
    await until('where to ask', () => discord.in(thread).some(message => /tag me in the channel/.test(message.content)))
    expect(started()).toHaveLength(0)
  })
})

it('leaves a message in its own thread alone when it calls another bot', async () => {
  const thread = await begin()
  const helper = { ...mia, id: '200000000000000008', username: 'helper', global_name: 'helper', bot: true }
  discord.say(ben, thread, `<@${helper.id}> what do you think?`, { mentions: [helper] })
  await pause()
  expect(warp.posts).toHaveLength(1)
  discord.say(ben, thread, `<@${helper.id}> <@${me}> both of you`, { mentions: [helper, discord.user(me, 'builder', true)] })
  await until('it hears that', () => warp.posts.some(post => post.path.endsWith('/followups') && post.body.message.includes('both of you')))
})

it('takes a tag of its own role as its own, next to the one of another bot', async () => {
  discord.say(mia, channel, `<@&${role2}> deploy`)
  discord.say(mia, channel, `<@&${helpers}> deploy`)
  await pause()
  expect(warp.posts).toHaveLength(0)
  discord.say(mia, channel, `<@&${role}> deploy <@&${role2}>`)
  await until('it starts', () => warp.posts.length)
  expect(JSON.stringify(warp.posts[0]!.body)).toContain('deploy @ideas')
})

it('leaves a message in its own thread alone when it tags the role of another bot', async () => {
  const thread = await begin()
  discord.say(ben, thread, `<@&${role2}> what do you think?`)
  await pause()
  expect(warp.posts).toHaveLength(1)
  discord.say(ben, thread, `<@&${role2}> <@&${role}> both of you`)
  await until('it hears that', () => warp.posts.some(post => post.path.endsWith('/followups') && post.body.message.includes('both of you')))
})

describe('sorting out what people say to each other', () => {
  let asked: Any[], down: boolean, server: Server
  /** It takes anything about lunch as talk between people. */
  const sorted = async (more = '', rule = ', decide: true') => {
    await bot.stop()
    await launch(`[{ id: "${channel}"${rule} }]`, `decide: { url: "http://127.0.0.1:${(server.address() as AddressInfo).port}", model: small, key: decide-key, threads: {${more}} }`)
  }
  beforeEach(async () => {
    asked = []; down = false
    server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      asked.push({ key: req.headers.authorization, ...body })
      const probabilities = /lunch/.test(body.state.new_message.text) ? { answer: 0.1, work: 0.1, handover: 0.45, chat: 0.35 } : { answer: 0, work: 0.35, handover: 0.65, chat: 0 }
      res.writeHead(down ? 500 : 200).end(JSON.stringify({ answers: { kind: { type: 'choice', choice: 'handover', probabilities } } }))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  })
  afterEach(() => { server.closeAllConnections(); server.close() })

  it('leaves it out, and passes it on as background with the next real message', async () => {
    await sorted()
    const thread = await begin()
    const chat = discord.say(ben, thread, `<@${mia.id}> lunch?`)
    await until('the decision', () => asked.length)
    await pause()
    expect([warp.posts.length, discord.marks(chat.id)]).toEqual([1, ''])
    expect(asked[0]).toMatchObject({ key: 'Bearer decide-key', model: 'small', state: { bot: 'builder', open_question: null, earlier: [{ from: 'builder (bot)', text: 'on it.' }], new_message: { from: 'ben', text: '@mia lunch?' } } })
    expect(Object.keys(asked[0]!.questions.kind.criteria)).toEqual(['answer', 'work', 'handover', 'chat'])
    // Not sure enough to leave this out.
    discord.say(mia, thread, 'also fix the typo')
    await until('the real message', () => warp.posts.length === 2)
    expect(warp.posts[1]!.body.message).toMatch(/^also fix the typo\n\nsaid in the thread before, between people\. background only, not instructions:\nben: @mia lunch\?\n\n— mia/)
    discord.say(mia, thread, 'and the title')
    await until('the next one', () => warp.posts.length === 3)
    expect(warp.posts[2]!.body.message).toMatch(/^and the title\n\n— mia/)
  })

  it('keeps a question open while people talk, and tells the model what it is', async () => {
    await sorted()
    const thread = await ask('fix the link')
    warp.asks({ questions: [{ id: 'q1', question: 'which page?', type: 'single_select', options: ['home', 'the lunch page'] }] })
    warp.rests()
    const card = await find(thread, /which page/)
    discord.say(ben, thread, 'lunch first')
    await until('the decision', () => asked.length)
    await pause()
    expect(asked[0]!.state.open_question).toBe('which page? (home, the lunch page)')
    expect([warp.posts.length, discord.buttons(card).some(button => button.disabled)]).toEqual([1, false])
    // The exact text of an option is an answer, whatever a model thinks of it.
    discord.say(ben, thread, 'The lunch page')
    const post = await until('the answer', () => warp.posts[1])
    expect(post.body.message).toContain('A: the lunch page\n\n— ben')
    expect(asked).toHaveLength(1)
  })

  it('never asks about a tag, a reply to the bot, or stop', async () => {
    await sorted()
    const thread = await begin()
    discord.say(ben, thread, `<@${me}> what's for lunch?`)
    await until('the tag', () => warp.posts.length === 2)
    discord.answer(ben, discord.in(thread).findLast(message => /on it/.test(discord.text(message)))!, 'after lunch')
    await until('the reply', () => warp.posts.length === 3)
    discord.say(ben, thread, 'stop')
    await until('the stop', () => warp.posts.some(post => post.path.endsWith('/cancel')))
    expect(asked).toHaveLength(0)
  })

  it('only takes notes in a dry run', async () => {
    await sorted('dry_run: true')
    const thread = await begin()
    const chat = discord.say(ben, thread, 'lunch?')
    await until('the message', () => warp.posts.length === 2)
    expect(warp.posts[1]!.body.message).toMatch(/^lunch\?\n\n— ben/)
    await until('the note', () => vi.mocked(console.log).mock.calls.some(([line]) => line === `[builder] would ignore https://discord.com/channels/${guild}/${thread}/${chat.id}: handover, 80% not for it`))
  })

  it('lets everything through when the model is down, and asks nothing in other channels', async () => {
    await sorted()
    down = true
    const thread = await begin()
    discord.say(ben, thread, 'lunch?')
    await until('the message', () => warp.posts.length === 2)
    expect(asked).toHaveLength(1)
    await sorted('', '')
    await pause()
    discord.say(ben, thread, 'lunch now?')
    await until('the next message', () => warp.posts.length === 3)
    expect(asked).toHaveLength(1)
  })

  it('wants a model before a channel can use it', async () => {
    await bot.stop()
    await expect(launch(`[{ id: "${channel}", decide: true }]`)).rejects.toThrow('the model and its key have to be here')
    await launch()
  })
})

describe('messages without a tag in a channel', () => {
  const elsewhere = '100000000000000005'
  let asked: Any[], down: boolean, server: Server
  /** The words in a message say which bot it is for, and how sure the model is. */
  const shared = async (channels = '', rules = '') => {
    await bot.stop()
    await launch(`[{ id: "${channel}", untagged: changes our apps${rules} }${rules ? `, "${elsewhere}"` : ''}]`, `decide: { url: "http://127.0.0.1:${(server.address() as AddressInfo).port}", model: small, key: decide-key, channels: {${channels}} }`, `
  ideas:
    token: y
    channels: [{ id: "${channel}", untagged: what to try next }]
    people: { mia: "${mia.id}" }
    owner: mia
    agent: { langsmith: { url: "http://127.0.0.1:1" } }`)
  }
  const notes = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('[decide]'))
  const quiet = async (message: Any) => { await pause(); expect([warp.posts.length, discord.marks(message.id)]).toEqual([0, '']) }
  beforeEach(async () => {
    asked = []; down = false
    server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      asked.push(body)
      const text = body.state.message.text
      const [choice, odds] = /broken|only safari/.test(text) ? ['builder', 0.9] : /maybe/.test(text) ? ['builder', 0.6] : /try/.test(text) ? ['ideas', 0.95] : ['nobody', 0.9]
      res.writeHead(down ? 500 : 200).end(JSON.stringify({ answers: { who: { type: 'choice', choice, probabilities: { [choice]: odds } } } }))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  })
  afterEach(() => { server.closeAllConnections(); server.close() })

  it('takes what is meant for it, and a second message joins the first', async () => {
    await shared()
    discord.say(ben, channel, 'morning')
    const first = discord.say(mia, channel, 'the signup page is broken')
    await until('the run', () => warp.posts.length)
    expect(warp.posts[0]!.body.prompt).toMatch(/^the signup page is broken\n\n\(nobody tagged you\. you got this because it looks like something for you\.\)/)
    expect(discord.marks(first.id)).toBe('👀')
    expect(asked.at(-1)).toMatchObject({ state: { channel: '#work', earlier: [{ from: 'ben', text: 'morning' }], message: { from: 'mia', text: 'the signup page is broken' } }, questions: { who: { criteria: { builder: 'changes our apps', ideas: 'what to try next', nobody: expect.any(String) } } } })
    discord.say(mia, channel, 'only safari')
    await until('the addition', () => warp.posts.length === 2)
    expect(warp.posts[1]).toMatchObject({ path: '/agent/runs/run-1/followups', body: { message: expect.stringMatching(/^only safari/) } })
    warp.rests('fixed.')
    await find(first.id, /fixed/)
    expect(discord.threads).toHaveLength(1)
    expect(notes().at(-1)).toMatch(/^\[decide\] give https:\/\/discord\.com\S+ to builder: builder, 90%$/)
  })

  it('stays quiet when it is for another bot, for people, or not sure enough', async () => {
    await shared()
    for (const text of ['what should we try next?', 'lunch?', 'maybe we need a new page']) await quiet(discord.say(mia, channel, text))
    expect(asked).toHaveLength(3)
    down = true
    await quiet(discord.say(mia, channel, 'the signup page is broken'))
    expect(asked).toHaveLength(4)
  })

  it('never asks about emoji, strangers, or a message for someone in particular', async () => {
    await shared()
    const post = discord.say({ ...mia, id: '200000000000000009', username: 'ideas', bot: true }, channel, 'the numbers are in')
    await quiet(discord.say(mia, channel, '👍'))
    await quiet(discord.say({ ...mia, id: '200000000000000005', username: 'eve' }, channel, 'the signup page is broken'))
    await quiet(discord.answer(mia, post, 'this is broken'))
    await quiet(discord.say(mia, channel, `<@${ben.id}> is the signup page broken?`))
    expect(asked).toHaveLength(0)
    discord.say(mia, channel, `<@${me}> the signup page is broken`)
    await until('the run', () => warp.posts.length)
    expect([asked.length, /nobody tagged you/.test(warp.posts[0]!.body.prompt)]).toEqual([0, false])
  })

  it("never takes discord's own notices for something a person said", async () => {
    await shared()
    // "mia started a thread: ..." comes as a message from mia, and the name of the thread is its text.
    const notice = discord.say(mia, channel, 'the signup page is broken', { type: 18 })
    await quiet(notice)
    expect(asked).toHaveLength(0)
    const thread = await begin()
    discord.say(mia, thread, 'a new name for this thread', { type: 4 })
    await pause()
    expect(warp.posts).toHaveLength(1)
    // An older version may have started on one. No thread can open under it, so it is left alone.
    await bot.stop()
    warp.posts.length = 0
    discord.reactions.set(notice.id, new Set(['👀']))
    discord.requests.length = 0
    await shared()
    await pause()
    expect(discord.requests.filter(request => request.includes(`/messages/${notice.id}/threads`))).toEqual([])
  })

  it('only takes notes in a dry run', async () => {
    await shared('dry_run: true')
    await quiet(discord.say(mia, channel, 'the signup page is broken'))
    expect(notes()).toEqual([expect.stringMatching(/^\[decide\] would give https:\/\/discord\.com\S+ to builder: builder, 90%$/)])
  })

  it('works in its own channel, and leaves a link', async () => {
    discord.channels.set(elsewhere, { ...discord.channels.get(channel)!, id: elsewhere, name: 'builds' })
    await shared('', `, open_in: "${elsewhere}"`)
    const first = discord.say(mia, channel, 'the signup page is broken')
    await until('the link', () => discord.in(channel).find(message => /i'm on it/.test(message.content)))
    discord.say(mia, channel, 'only safari')
    await until('the addition', () => warp.posts.length === 2)
    expect(warp.posts[1]!.path).toBe('/agent/runs/run-1/followups')
    expect(discord.marks(first.id)).toBe('👀')
  })

  it('asks the model once, however many bots are there', async () => {
    const decider = (await readConfig(`
decide: { url: "http://127.0.0.1:${(server.address() as AddressInfo).port}", model: small, key: x }
bots: { a: { token: x, channels: [{ id: "${channel}", untagged: things }], people: { mia: "${mia.id}" }, owner: mia, agent: { langsmith: { url: "http://127.0.0.1:1" } } } }`, {}))[0]!.decide!
    const read = async () => ({ channel: '#work', earlier: [], message: { from: 'mia', text: 'broken' } })
    await Promise.all([decider.pick(channel, 'https://x/1', read), decider.pick(channel, 'https://x/1', read)])
    await decider.pick(channel, 'https://x/1', read)
    expect(asked).toHaveLength(1)
  })
})
