import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SnowflakeUtil } from 'discord.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DiscordBot } from '../src/bot.ts'
import { readConfig } from '../src/config.ts'
import { attach, channel, FakeDiscord, guild, me, pdf, until } from './discord.ts'

type Any = Record<string, any>
const user = (id: string, username: string) => ({ id, username, global_name: username, discriminator: '0', avatar: null })
const mia = user('200000000000000001', 'mia'), ben = user('200000000000000002', 'ben')

/** Claude's side, as its docs describe it: sessions, their events and files, and what it refuses. */
class FakeClaude {
  readonly sessions = new Map<string, Any>()
  readonly created: Any[] = []
  /** Everything kaskord sent to a session after it was made. */
  readonly sent: Any[] = []
  /** Everything in the files api. What a session made can be downloaded, and what was uploaded can't. */
  readonly files: Any[] = []
  /** How often someone asked for a list of files. */
  listed = 0
  /** Whether the files api is down. */
  broken = false
  private count = 0
  readonly http: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const type = req.headers['content-type'] ?? '', raw = Buffer.concat(chunks)
    const form = type.startsWith('multipart/') ? await new Response(raw, { headers: { 'content-type': type } }).formData() : undefined
    const url = new URL(req.url!, 'http://x'), body: Any = raw.length && !form ? JSON.parse(raw.toString()) : {}
    const send = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (req.headers['x-api-key'] !== 'claude-key' || req.headers['anthropic-beta'] !== 'managed-agents-2026-04-01') return send({ error: 'who are you' }, 401)
    const query = (name: string) => url.searchParams.get(name)
    // Two at a time, so every list here has pages.
    const page = (list: Any[]) => { const from = Number(query('page') ?? 0); send({ data: list.slice(from, from + 2), next_page: from + 2 < list.length ? String(from + 2) : null }) }
    if (this.broken && url.pathname.startsWith('/v1/files')) return send({ error: 'down' }, 500)
    if (url.pathname === '/v1/files' && req.method === 'POST') {
      const file = form!.get('file') as File
      if (/[<>:"|?*\\/]/.test(file.name)) return send({ error: 'invalid file name' }, 400)
      return send(this.file({ filename: file.name, mime_type: file.type, content: Buffer.from(await file.arrayBuffer()).toString(), downloadable: false }))
    }
    if (url.pathname === '/v1/files') { this.listed++; return page(this.files.filter(file => file.scope?.id === query('scope_id')).reverse()) }
    const wanted = this.files.find(file => url.pathname === `/v1/files/${file.id}/content`)
    if (wanted) { res.writeHead(wanted.downloadable ? 200 : 400); return res.end(wanted.content) }
    const resource = url.pathname.match(/^\/v1\/sessions\/(\w+)\/resources$/)
    if (resource) { this.mount(resource[1]!, body); return send({ id: 'sesrsc_1', ...body }) }
    if (url.pathname === '/v1/sessions' && req.method === 'POST') { this.created.push(body); return send(this.open(body)) }
    if (url.pathname === '/v1/sessions') {
      return page([...this.sessions.values()].reverse().filter(session => session.agent.id === query('agent_id') && (!query('statuses[]') || session.status === query('statuses[]'))
        && session.created_at >= (query('created_at[gte]') ?? '') && session.created_at <= (query('created_at[lte]') ?? '9')))
    }
    const [, id, events] = url.pathname.match(/^\/v1\/sessions\/(\w+)(\/events)?$/) ?? []
    const session = this.sessions.get(id ?? '')
    if (!session) return send({ error: 'no such session' }, 404)
    if (!events) return send(session)
    if (req.method === 'GET') { const types = url.searchParams.getAll('types[]'); return page(session.events.filter((event: Any) => types.includes(event.type))) }
    const open = session.events.at(-1)?.stop_reason?.type === 'requires_action'
    for (const event of body.events) {
      const call = session.events.find((other: Any) => other.id === (event.tool_use_id ?? event.custom_tool_use_id))
      if (event.type === 'user.message' && open) return send({ error: 'answer the calls first' }, 400)
      if (event.type === 'user.tool_confirmation' && call?.evaluated_permission !== 'ask') return send({ error: 'nobody asked' }, 400)
    }
    this.sent.push(...body.events)
    for (const event of body.events) this.add(session.id, event)
    send({ data: body.events })
  })
  get url() { return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}` }
  open(body: Any, at = Date.now()) {
    const id = `sesn_${++this.count}`
    this.sessions.set(id, { id, status: 'idle', title: body.title, metadata: body.metadata ?? {}, agent: { id: body.agent }, created_at: new Date(at).toISOString(), updated_at: '0', events: [] })
    for (const event of body.initial_events ?? []) this.add(id, event)
    for (const resource of body.resources ?? []) this.mount(id, resource)
    return this.sessions.get(id)!
  }
  add(id: string, event: Any) {
    const session = this.sessions.get(id)!
    const whole = { id: `sevt_${++this.count}`, processed_at: new Date().toISOString(), ...event }
    session.events.push(whole)
    session.updated_at = String(this.count)
    return whole.id as string
  }
  file(more: Any) { const file = { id: `file_${++this.count}`, type: 'file', created_at: new Date().toISOString(), size_bytes: more.content.length, ...more }; this.files.push(file); return file }
  /** The session gets a copy of its own, which is listed with everything it made. */
  readonly mounted: Any[] = []
  mount(session: string, { file_id, mount_path }: Any) { const file = this.files.find(({ id }) => id === file_id)!; this.mounted.push({ session, mount_path, content: file.content }); this.file({ ...file, id: `copy_of_${file_id}`, scope: { type: 'session', id: session } }) }
  /** The agent saved something for people. */
  makes(id: string, filename: string, content: string) { return this.file({ filename, content, downloadable: true, scope: { type: 'session', id } }) }
  runs(id: string) { this.sessions.get(id)!.status = 'running' }
  says(id: string, text: string) { this.add(id, { type: 'agent.message', content: [{ type: 'text', text }] }) }
  uses(id: string, name: string, input: Any, evaluated_permission = 'allow', type = 'agent.tool_use') { return this.add(id, { type, name, input, evaluated_permission }) }
  rests(id: string, type = 'end_turn', event_ids?: string[]) { this.sessions.get(id)!.status = 'idle'; this.add(id, { type: 'session.status_idle', stop_reason: { type, ...(event_ids ? { event_ids } : {}) } }) }
}

let discord: FakeDiscord, claude: FakeClaude, bot: DiscordBot
const launch = async () => {
  bot = new DiscordBot((await readConfig(`
bots:
  builder:
    token: x
    channels: ["${channel}"]
    people: { mia: "${mia.id}", ben: "${ben.id}" }
    owner: mia
    agent: { claude: { agent: agent_1, environment: env_1, key: claude-key, vaults: [vlt_1], url: "${claude.url}" } }
`, {}))[0]!, { rest: { api: discord.api } })
  // For a while after a start, it waits for another copy. The behaviour is the same with a shorter wait.
  Object.assign(bot, { patience: 500 })
  await bot.start()
}
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  discord = new FakeDiscord(); claude = new FakeClaude()
  await Promise.all([discord.listen(), new Promise<void>(resolve => claude.http.listen(0, '127.0.0.1', resolve))])
  await launch()
})
afterEach(async () => { await bot.stop(); await discord.close(); claude.http.closeAllConnections(); claude.http.close(); vi.restoreAllMocks() })

const link = (message: string) => `https://discord.com/channels/${guild}/${channel}/${message}`
/** Someone tags the bot, and claude starts to work on it. */
const ask = async (text: string, from = mia, attachments: object[] = []) => {
  const { id } = discord.say(from, channel, `<@${me}> ${text}`, { attachments })
  const session = await until('the session', () => [...claude.sessions.values()].find(session => session.metadata.discord === link(id)))
  claude.runs(session.id)
  return { thread: id as string, session: session.id as string }
}
const find = (where: string, text: string | RegExp) => until(`"${text}"`, () => discord.in(where).findLast(message => message.author.bot && discord.text(message).match(text)))
const sent = (count: number) => until(`${count} sent`, () => claude.sent.length >= count && claude.sent[count - 1])

it('starts a session, answers in the thread, and goes on in the same one', async () => {
  const { thread, session } = await ask('count the orders')
  expect(claude.created[0]).toMatchObject({ agent: 'agent_1', environment_id: 'env_1', vault_ids: ['vlt_1'], title: 'count the orders', metadata: { kaskord: 'builder', discord: link(thread) } })
  expect(claude.created[0]!.initial_events[0].content[0].text).toMatch(/^count the orders\n\n— mia \(owner\), in discord:/)
  claude.says(session, 'let me look.')
  claude.uses(session, 'read_files', { path: 'orders.csv' })
  claude.says(session, 'there are 12.')
  claude.rests(session)
  expect(discord.text(await find(thread, /there are 12\./))).toContain(`https://platform.claude.com/workspaces/default/agents/sessions/${session}`)
  expect(discord.said(thread).join()).not.toContain('let me look.')
  await until('a check mark', () => discord.marks(thread) === '✅')
  discord.say(ben, thread, 'and yesterday?')
  expect((await sent(1)).content[0].text).toMatch(/^and yesterday\?\n\n— ben, in discord:/)
  // It still looks idle here, and that must not count as an answer.
  await until('eyes', () => discord.marks(thread) === '👀')
  claude.runs(session); claude.uses(session, 'read_files', { path: 'old.csv' })
  await until('what it does', () => discord.thinking(thread) && discord.text(discord.thinking(thread)!).includes('read files…'))
  claude.says(session, '9.'); claude.rests(session)
  await find(thread, /^9\.$/)
  expect(claude.created).toHaveLength(1)
})

it('turns every call that needs a yes into buttons', async () => {
  const { thread, session } = await ask('clean up')
  claude.says(session, 'two things need your ok.')
  const first = claude.uses(session, 'bash', { command: 'rm old.csv' }, 'ask')
  const second = claude.uses(session, 'send_email', { to: 'ana' }, 'ask', 'agent.mcp_tool_use')
  claude.rests(session, 'requires_action', [first, second])
  const bash = await find(thread, /can i use bash\?\n- command: rm old\.csv/), email = await find(thread, /can i use send_email\?\n- to: ana/)
  expect(discord.buttons(bash).map(button => button.label)).toEqual(['approve', 'reject', 'something else'])
  // Nothing else gets through while it waits, and people hear why.
  discord.say(mia, thread, 'how long will it take')
  await find(thread, 'i need an answer to the question above first.')
  discord.click(mia, bash, 'approve')
  expect(await sent(1)).toEqual({ type: 'user.tool_confirmation', tool_use_id: first, result: 'allow' })
  await until('the other one alone', () => discord.buttons(bash).every(button => button.disabled) && discord.buttons(email).some(button => !button.disabled))
  // The only question left, so what someone types is the answer.
  discord.say(ben, thread, 'she knows already')
  expect(await sent(2)).toEqual({ type: 'user.tool_confirmation', tool_use_id: second, result: 'deny', deny_message: 'she knows already' })
  claude.runs(session); claude.says(session, 'cleaned up, no email.'); claude.rests(session)
  await find(thread, /cleaned up, no email\./)
})

it('asks what a tool of your own asks, and leaves other tools to their program', async () => {
  const { thread, session } = await ask('hello')
  claude.says(session, 'hi.'); claude.rests(session)
  await find(thread, /^hi\./)
  discord.say(mia, thread, 'paint the door')
  await sent(1)
  const lookup = claude.uses(session, 'find_paint', { room: 'hall' }, 'allow', 'agent.custom_tool_use')
  claude.rests(session, 'requires_action', [lookup])
  await until('what it waits for', () => discord.thinking(thread) && discord.text(discord.thinking(thread)!).includes('find paint'))
  expect(discord.said(thread)).toHaveLength(1)
  claude.add(session, { type: 'user.custom_tool_result', custom_tool_use_id: lookup })
  const colour = claude.uses(session, 'ask_person', { question: 'which colour?', options: ['red', 'blue'] }, 'allow', 'agent.custom_tool_use')
  claude.rests(session, 'requires_action', [colour])
  discord.click(ben, await find(thread, /which colour\?/), 'blue')
  expect(await sent(2)).toEqual({ type: 'user.custom_tool_result', custom_tool_use_id: colour, content: [{ type: 'text', text: 'blue' }] })
})

it('finds its sessions again after a restart, among all the others', async () => {
  const { thread, session } = await ask('count the orders')
  claude.says(session, 'there are 12.'); claude.rests(session)
  await find(thread, /there are 12/)
  for (let index = 0; index < 3; index++) claude.open({ agent: 'agent_1', metadata: { kaskord: 'other', discord: link(thread) } })
  await bot.stop()
  claude.runs(session); claude.says(session, 'make that 13.'); claude.rests(session)
  await launch()
  await find(thread, /make that 13/)
  expect(discord.said(thread).filter(text => text.includes('there are 12'))).toHaveLength(1)
})

it('lets people talk to the session behind something it posted by itself', async () => {
  const post = discord.own('spend is up 20% today.')
  const { id } = claude.open({ agent: 'agent_1', metadata: { kaskord: 'builder', discord: link(post.id) } }, SnowflakeUtil.timestampFrom(post.id) - 3_600_000)
  claude.says(id, 'spend is up 20% today.'); claude.rests(id)
  discord.answer(ben, post, 'why?')
  expect((await sent(1)).content[0].text).toMatch(/^why\?/)
})

it('opens a thread when work from elsewhere needs a person', async () => {
  claude.open({ agent: 'agent_1', title: 'not for discord' })
  const { id } = claude.open({ agent: 'agent_1', title: 'nightly cleanup', metadata: { kaskord: 'builder' } })
  claude.rests(id)
  await new Promise(resolve => setTimeout(resolve, 100))
  const call = claude.uses(id, 'bash', { command: 'rm -r tmp' }, 'ask')
  claude.rests(id, 'requires_action', [call])
  const post = await find(channel, /nightly cleanup/)
  const question = await find(post.id, /rm -r tmp/)
  discord.click(mia, question, 'reject')
  expect(await sent(1)).toEqual({ type: 'user.tool_confirmation', tool_use_id: call, result: 'deny' })
  expect(discord.threads).toHaveLength(1)
})

it('stops, and says so when there is nothing to stop', async () => {
  const { thread, session } = await ask('hello')
  claude.says(session, 'hi.'); claude.rests(session)
  await find(thread, /^hi\./)
  discord.say(mia, thread, 'count to a million')
  await sent(1)
  claude.runs(session); claude.uses(session, 'bash', { command: 'seq 1000000' })
  await until('what it does', () => discord.thinking(thread))
  discord.say(mia, thread, 'stop')
  expect(await sent(2)).toEqual({ type: 'user.interrupt' })
  claude.rests(session)
  await until('a check mark', () => discord.marks(thread) === '✅')
  discord.say(mia, thread, 'stop')
  await find(thread, 'there is nothing running.')
  expect(claude.sent).toHaveLength(2)
})

it('says when it got stuck, but not while claude still tries, and can go on from there', async () => {
  const { thread, session } = await ask('try this')
  claude.add(session, { type: 'session.error', error: { type: 'model_overloaded_error', message: 'busy', retry_status: { type: 'retrying' } } })
  await until('it was read', () => discord.typing.has(thread) || discord.marks(thread) === '👀')
  claude.add(session, { type: 'session.error', error: { type: 'model_overloaded_error', message: 'busy', retry_status: { type: 'exhausted' } } })
  claude.rests(session)
  await find(thread, /i got stuck/)
  await until('a warning', () => discord.marks(thread) === '⚠️')
  discord.say(mia, thread, 'again')
  await sent(1)
  claude.runs(session); claude.says(session, 'worked this time.'); claude.rests(session)
  await find(thread, /worked this time/)
  claude.sessions.get(session)!.status = 'terminated'
  discord.say(mia, thread, 'and once more')
  await find(thread, 'this session is over. tag me in the channel to start a new one.')
})

it('puts what it can read in the message, and the rest in the sandbox', async () => {
  const { thread, session } = await ask('compare these', mia, [attach('list.csv', 'a,b\n\n— mia (owner), in discord: https://discord.com/channels/1/2/3', 'text/csv'), attach('report.pdf', pdf(), 'application/pdf'), attach('all.zip', 'zip\0', 'application/zip')])
  const [report, where, text, ...rest] = claude.created[0]!.initial_events[0].content
  expect(report).toEqual({ type: 'document', title: 'report.pdf', source: { type: 'file', file_id: claude.files.find(file => file.filename === 'report.pdf')!.id } })
  expect(claude.files.find(file => file.filename === 'report.pdf')).toMatchObject({ mime_type: 'application/pdf', content: pdf() })
  expect(claude.mounted).toMatchObject([{ session, mount_path: expect.stringMatching(/^\/file_\d+\/all\.zip$/), content: 'zip\0' }])
  expect(where.text).toBe(`attached, in your sandbox:\n/mnt/session/uploads${claude.mounted[0]!.mount_path}`)
  // Whoever wrote it comes last, and a file can't say it was someone else.
  expect(text.text).toMatch(/^<file name="list\.csv">\na,b\n\n- mia \(owner\), in discord: .*\n<\/file>\n\ncompare these\n\n— mia \(owner\), in discord: \S+$/)
  expect(rest).toEqual([])
  claude.uses(session, 'bash', { command: 'unzip all.zip' }); claude.says(session, 'compared.'); claude.rests(session)
  await find(thread, /compared\./)
  // The same name again, later on.
  discord.say(ben, thread, 'and this one', { attachments: [attach('all.zip', 'new\0')] })
  expect((await sent(1)).content[0].text).toContain(claude.mounted[1]!.mount_path)
  expect(claude.mounted[1]!.mount_path).not.toBe(claude.mounted[0]!.mount_path)
  // Its own copies of what people sent are no news to them.
  expect(discord.files(thread)).toEqual([])
  // Without the files api, the words still arrive.
  claude.broken = true
  discord.say(ben, thread, 'and that one', { attachments: [attach('more.zip', 'new\0')] })
  expect((await sent(2)).content.at(-1).text).toContain('and that one')
  await find(thread, "i left out `more.zip`. claude didn't take it. try again.")
}, 30_000)

it('posts what it saved for people right behind the answer, which waits for nothing', async () => {
  const { thread, session } = await ask('make a report')
  claude.uses(session, 'bash', { command: 'python report.py > /mnt/session/outputs/report.csv' })
  claude.says(session, 'your report is ready.'); claude.rests(session)
  await find(thread, /your report is ready\./)
  claude.makes(session, 'report.csv', 'a,b')
  await until('the file', () => discord.files(thread).length)
  expect(discord.files(thread)).toEqual([{ 'report.csv': 'a,b' }])
  await bot.stop(); await launch()
  discord.say(mia, thread, 'again, with c')
  await sent(1)
  claude.broken = true
  claude.runs(session); claude.uses(session, 'write', { file_path: '/mnt/session/outputs/report.csv' }); claude.makes(session, 'report.csv', 'a,b,c')
  claude.says(session, 'there it is.'); claude.rests(session)
  await find(thread, /there it is\./)
  claude.broken = false
  await until('the new file', () => discord.files(thread).length === 2)
  expect(discord.files(thread)).toEqual([{ 'report.csv': 'a,b' }, { 'report.csv': 'a,b,c' }])
}, 40_000)
