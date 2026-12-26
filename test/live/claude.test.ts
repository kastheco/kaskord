import { existsSync } from 'node:fs'
import { crc32, deflateSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFailed, vi } from 'vitest'
import { DiscordBot } from '../../src/bot.ts'
import { readConfig } from '../../src/config.ts'
import { attach, channel, FakeDiscord, me, until } from '../discord.ts'

/**
 * The real claude, through the real bot, with a small fake discord in between. It needs a key and nothing else:
 *
 *   ANTHROPIC_API_KEY=sk-ant-... pnpm test:claude
 *
 * It makes an agent and an environment of its own and puts them away at the end. KASKORD_TEST_MODEL picks another model.
 */
if (existsSync('.env')) process.loadEnvFile()
const key = process.env.ANTHROPIC_API_KEY ?? ''
const api = (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/$/, '')
const model = process.env.KASKORD_TEST_MODEL ?? 'claude-haiku-5-5'
const slow = 240_000
/** Nobody else's file has this name, so it can be deleted at the end. */
const upload = `kaskord-test-${Date.now()}.bin`

type Any = Record<string, any>
const call = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(`${api}/v1/${path}`, {
  method, headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'managed-agents-2026-04-01', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}).then(async response => {
  const text = await response.text()
  if (!response.ok) throw new Error(`claude said ${response.status} to ${method} ${path}: ${text.slice(0, 500)}`)
  return text ? JSON.parse(text) as Any : {}
})
const mine = async () => (await call(`sessions?agent_id=${agent}&limit=100`)).data as Any[]

const mia = { id: '200000000000000001', username: 'mia', global_name: 'mia', discriminator: '0', avatar: null }
let agent = '', environment = '', failed = 0, discord: FakeDiscord, bot: DiscordBot
const launch = async () => {
  bot = new DiscordBot((await readConfig(`
bots:
  builder:
    token: x
    channels: ["${channel}"]
    people: { mia: "${mia.id}" }
    owner: mia
    agent: { claude: { agent: ${agent}, environment: ${environment}, key: "\${KEY}", url: "${api}" } }
`, { KEY: key }))[0]!, { rest: { api: discord.api } })
  await bot.start()
}

beforeAll(async () => {
  if (!key) throw new Error('put your key in ANTHROPIC_API_KEY, or in a .env file here.')
  const name = `kaskord test ${new Date().toISOString().slice(0, 19)}`
  environment = (await call('environments', { name, config: { type: 'cloud', networking: { type: 'limited' } } })).id
  agent = (await call('agents', {
    name, model,
    system: `You are used to test a chat app. Do exactly what you are asked and answer in as few words as possible.
When you are asked to run a command, run exactly that command with bash, once. When someone turns it down, don't try again: repeat the reason they gave, word for word.
When you are asked to let a person choose, call ask_person, and then say what they chose.`,
    tools: [
      { type: 'agent_toolset_20260401', default_config: { enabled: false }, configs: [{ name: 'bash', enabled: true, permission_policy: { type: 'always_ask' } }] },
      { type: 'custom', name: 'ask_person', description: 'Asks a person a question and returns their answer.', input_schema: { type: 'object', properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, required: ['question'] } },
    ],
  })).id
  console.log(`agent ${agent} with ${model}`)
})
afterAll(async () => {
  if (!agent) return
  const sessions = await mine()
  const cents = sessions.reduce((sum, session) => sum + Number(session.usage?.list_cost?.amount ?? 0), 0)
  console.log(`${sessions.length} sessions, ${cents ? `about $${(cents / 100).toFixed(2)} at list price` : 'under a cent at list price'}`)
  // What went wrong can be looked up in the console.
  if (failed) console.log(`the sessions are still there: ${sessions.map(session => session.id).join(', ')}`)
  else for (const { id, status } of sessions) if (status !== 'running') await call(`sessions/${id}`, undefined, 'DELETE').catch(error => console.log(error.message))
  // Uploads stay when their session goes.
  for (const { id, filename } of (await call('files?limit=100')).data as Any[]) if (filename === upload) await call(`files/${id}`, undefined, 'DELETE').catch(error => console.log(error.message))
  await call(`agents/${agent}/archive`, {})
  await call(`environments/${environment}/archive`, {})
})

const quiet = console.log
beforeEach(async () => {
  discord = new FakeDiscord()
  await discord.listen()
  await launch()
  // The key is never in here, and the words are only those of this test, so it can be pasted anywhere.
  onTestFailed(async () => {
    failed++
    for (const { id, status } of (await mine()).slice(0, 2)) {
      const { data } = await call(`sessions/${id}/events?limit=200`) as { data: Any[] }
      quiet(`\n${id} is ${status}\n${data.filter(({ type }) => !type.startsWith('span.')).map(event => `  ${[event.id, event.type, event.name, event.evaluated_permission, event.stop_reason && JSON.stringify(event.stop_reason), event.result, event.tool_use_id ?? event.custom_tool_use_id, event.error && JSON.stringify(event.error), event.processed_at ?? 'not read yet'].filter(Boolean).join(' ')}`).join('\n')}`)
    }
    quiet(`\nin discord:\n${[channel, ...discord.threads.map(thread => thread.id)].flatMap(where => discord.in(where).map(message => `  ${message.author.username}: ${discord.text(message).slice(0, 200).replaceAll('\n', ' / ')}`)).join('\n')}`)
  })
})
afterEach(async () => { await bot.stop(); await discord.close(); vi.restoreAllMocks() })

const ask = (text: string, extra: Any = {}) => discord.say(mia, channel, `<@${me}> ${text}`, extra).id as string
const find = (where: string, text: RegExp) => until(`${text}`, () => discord.in(where).findLast(message => message.author.bot && message.components?.[0]?.id !== 100 && discord.text(message).match(text)), slow)
const open = (thread: string) => discord.in(thread).filter(message => discord.buttons(message).some(button => button.label === 'approve' && !button.disabled))
const check = (thread: string) => until('a check mark', () => discord.marks(thread) === '✅', slow)

it('answers, and still knows what was said after a restart', async () => {
  const thread = ask('the word is lantern. reply with just: ok')
  expect(discord.text(await find(thread, /ok/i))).toContain('platform.claude.com')
  await check(thread)
  await bot.stop()
  await launch()
  discord.say(mia, thread, 'what was the word?')
  await find(thread, /lantern/i)
  expect(await mine()).toHaveLength(1)
})

it('asks before it runs a command, and runs it after a yes', async () => {
  const thread = ask('run this command: echo $((6*7))-lanterns')
  const card = await find(thread, /can i use bash\?/)
  expect(discord.text(card)).toContain('echo $((6*7))-lanterns')
  discord.click(mia, card, 'approve')
  await find(thread, /42-lanterns/)
  await check(thread)
})

it('takes typed words for a no, and passes the reason on', async () => {
  const thread = ask('run this command: echo hello')
  await find(thread, /can i use bash\?/)
  discord.say(mia, thread, 'the moon is too bright')
  await find(thread, /moon is too bright/i)
  expect(open(thread)).toEqual([])
})

it('handles two calls at once', async () => {
  const thread = ask('run these two commands in two separate bash calls, both at the same time: echo first-$((1+1)) and echo second-$((2+2)). then tell me both results.')
  await until('both results', () => {
    for (const card of open(thread)) discord.click(mia, card, 'approve')
    return discord.said(thread).some(text => /first-2/.test(text) && /second-4/.test(text) && !/can i use/.test(text))
  }, slow)
  quiet(`it asked for ${discord.in(thread).filter(message => /can i use bash/.test(discord.text(message))).length} calls`)
})

it('turns a question from a custom tool into buttons', async () => {
  const thread = ask('let a person choose between red and blue')
  const card = await until('the question', () => discord.in(thread).find(message => discord.buttons(message).some(button => /^blue$/i.test(button.label))), slow)
  discord.click(mia, card, discord.buttons(card).find(button => /^blue$/i.test(button.label))!.label)
  await until('the answer', () => discord.said(thread).at(-1)?.match(/blue/i) && discord.marks(thread) === '✅', slow)
})

it('sees a picture', async () => {
  const thread = ask('which colour is this picture? one word.', { attachments: [{ id: '1', filename: 'red.png', content_type: 'image/png', size: 200, url: `data:image/png;base64,${red()}` }] })
  await find(thread, /red/i)
})

it('reads what is attached, in the message and in its sandbox', async () => {
  // Not text, so it has to go into the sandbox.
  const thread = ask('two files are attached. you can read the first one right here. for the second one, run cat on its path. then tell me the word in each of them.', { attachments: [attach('first.txt', 'the word is lantern'), attach(upload, 'the word is \0 harbour')] })
  discord.click(mia, await find(thread, /can i use bash\?/), 'approve')
  await until('both words', () => discord.said(thread).some(text => /lantern/i.test(text) && /harbour/i.test(text) && !/can i use/.test(text)), slow)
})

it('sends a file it made, with its answer', async () => {
  const thread = ask('run this command: echo lantern-$((6*7)) > /mnt/session/outputs/word.txt. then reply with just: saved')
  discord.click(mia, await find(thread, /can i use bash\?/), 'approve')
  await find(thread, /^saved/i)
  await until('the file', () => discord.files(thread).length, slow)
  expect(discord.files(thread)).toEqual([{ 'word.txt': 'lantern-42\n' }])
})

it('stops in the middle of something, and can go on', async () => {
  const thread = ask('run this command: sleep 280')
  discord.click(mia, await find(thread, /can i use bash\?/), 'approve')
  await until('it runs', async () => (await mine())[0]?.status === 'running', slow)
  await new Promise(resolve => setTimeout(resolve, 5000))
  const began = Date.now()
  discord.say(mia, thread, 'stop')
  await find(thread, /^stopped\.$/)
  await until('it is idle', async () => (await mine())[0]?.status === 'idle', slow)
  quiet(`it took ${Math.round((Date.now() - began) / 1000)}s to stop`)
  discord.say(mia, thread, 'never mind that. reply with just: still here')
  await find(thread, /still here/i)
})

it('opens a thread for a session that started elsewhere', async () => {
  await call('sessions', { agent, environment_id: environment, title: 'nightly check', metadata: { kaskord: 'builder' }, initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'run this command: echo good night' }] }] })
  const post = await find(channel, /nightly check/)
  discord.click(mia, await find(post.id, /can i use bash\?/), 'approve')
  await find(post.id, /good night/i)
})

/** A red square. */
function red() {
  const part = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), size = Buffer.alloc(4), sum = Buffer.alloc(4)
    size.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const side = 64, head = Buffer.alloc(13), row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: side }, () => [220, 20, 20]).flat())])
  head.writeUInt32BE(side, 0); head.writeUInt32BE(side, 4); head.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(Buffer.concat(Array.from({ length: side }, () => row)))), part('IEND', Buffer.alloc(0))]).toString('base64')
}
