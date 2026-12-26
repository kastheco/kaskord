import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SnowflakeUtil } from 'discord.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DiscordBot } from '../src/bot.ts'
import { readConfig } from '../src/config.ts'
import { channel, FakeDiscord, guild, me, until } from './discord.ts'

type Any = Record<string, any>
const user = (id: string, username: string) => ({ id, username, global_name: username, discriminator: '0', avatar: null })
const mia = user('200000000000000001', 'mia'), ben = user('200000000000000002', 'ben')

/** Claude's side, as its docs describe it: sessions, their events, and what it refuses. */
class FakeClaude {
  readonly sessions = new Map<string, Any>()
  readonly created: Any[] = []
  /** Everything kaskord sent to a session after it was made. */
  readonly sent: Any[] = []
  private count = 0
  readonly http: Server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const url = new URL(req.url!, 'http://x'), body: Any = raw ? JSON.parse(raw) : {}
    const send = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (req.headers['x-api-key'] !== 'claude-key' || req.headers['anthropic-beta'] !== 'managed-agents-2026-04-01') return send({ error: 'who are you' }, 401)
    const query = (name: string) => url.searchParams.get(name)
    // Two at a time, so every list here has pages.
    const page = (list: Any[]) => { const from = Number(query('page') ?? 0); send({ data: list.slice(from, from + 2), next_page: from + 2 < list.length ? String(from + 2) : null }) }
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
    return this.sessions.get(id)!
  }
  add(id: string, event: Any) {
    const session = this.sessions.get(id)!
    const whole = { id: `sevt_${++this.count}`, processed_at: new Date().toISOString(), ...event }
    session.events.push(whole)
    session.updated_at = String(this.count)
    return whole.id as string
  }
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
const ask = async (text: string, from = mia) => {
  const { id } = discord.say(from, channel, `<@${me}> ${text}`)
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
