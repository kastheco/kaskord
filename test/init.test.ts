import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DiscordBot } from '../src/bot.ts'
import { readConfig } from '../src/config.ts'
import { init } from '../src/init.ts'
import { channel, FakeDiscord, guild, me, until } from './discord.ts'

let discord: FakeDiscord, folder: string, said: string[], claude: Server | undefined
beforeEach(async () => { discord = new FakeDiscord(); await discord.listen(); folder = await mkdtemp(join(tmpdir(), 'kaskord-')); said = [] })
afterEach(async () => { await discord.close(); claude?.close(); claude = undefined; await rm(folder, { recursive: true }); vi.restoreAllMocks() })

/** Someone at the keyboard. The answers are used up in order, and each one says which question it is for. */
const sit = async (answers: [question: RegExp, answer: string][], options = {}) => {
  let list = ''
  await init({
    say: text => { said.push(text); list = text },
    async ask(text) {
      const [question, answer] = answers.shift() ?? [/^nothing$/, '']
      expect(text === '> ' ? list : text).toMatch(question)
      return answer
    },
  }, { folder, discord: `${discord.api}/v10`, pause: 10, ...options })
  expect(answers).toEqual([])
}
const file = (name: string) => readFile(join(folder, name), 'utf8')

it('makes a bot that works, from a token and a few answers', async () => {
  await sit([[/its token/, 'bad-token'], [/its token/, 'good-token'], [/who can use it, besides you \(mia\)/, '2'], [/what does it speak for/, '4']])
  expect(said.join('\n')).toContain("discord doesn't know that token")
  expect(said.join('\n')).toContain('where can people tag it? work')
  expect(discord.app.flags).toBe(1 << 19)
  expect(await file('.env')).toBe('BUILDER_BOT_DISCORD_TOKEN=good-token\n')
  expect((await stat(join(folder, '.env'))).mode & 0o777).toBe(0o600)
  expect(await file('kaskord.yaml')).not.toContain('good-token')
  // The proof is that it runs.
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const [config] = await readConfig(await file('kaskord.yaml'), { BUILDER_BOT_DISCORD_TOKEN: 'good-token' }, folder)
  expect(config).toMatchObject({ name: 'builder-bot', token: 'good-token', people: [{ id: '200000000000000001', name: 'mia', owner: true }], roles: [{ id: guild, name: 'everyone' }] })
  const bot = new DiscordBot(config!, { rest: { api: discord.api } })
  await bot.start()
  const { id } = discord.say(discord.user('200000000000000009', 'eve'), channel, `<@${me}> hello`)
  await until('the answer', () => discord.in(id).some(message => message.content?.includes('eve said: hello')))
  await bot.stop()
})

it('waits until it is on a server, and until it can see the channel', async () => {
  const [server] = discord.guilds
  discord.guilds = []
  discord.app = { ...discord.app, flags: 1 << 18, team: { owner_user_id: '5', members: [{ user: { id: '4', username: 'ben' } }, { user: { id: '5', username: 'ana' } }] } }
  discord.channels.set('100000000000000009', { id: '100000000000000009', type: 0, guild_id: guild, name: 'secret', position: 1 })
  discord.closed.add('100000000000000009')
  const done = sit([[/its token/, 'good-token'], [/where can people tag it/, '#nowhere'], [/where can people tag it|a number/, 'secret'], [/it can't see #secret/, ''], [/where can people tag it/, '1'], [/besides you \(ana\)/, '1'], [/what does it speak for/, '4']])
  await until('the invite', () => said.join('\n').includes(`client_id=${me}&scope=bot+applications.commands&permissions=`))
  discord.guilds = [server!]
  await done
  expect(await file('kaskord.yaml')).toMatch(/channels:\n\s+- "100000000000000002"\n\s+people:\n\s+ana: "5"\n\s+owner: ana/)
  // It could read messages already, so there was nothing to change.
  expect(discord.requests).not.toContain('PATCH /applications/@me')
})

it('looks up the agents of a claude key', async () => {
  claude = createServer((req, res) => {
    const good = req.headers['x-api-key'] === 'claude-key'
    res.writeHead(good ? 200 : 401, { 'content-type': 'application/json' }).end(JSON.stringify({ data: req.url!.startsWith('/v1/agents') ? [{ id: 'agent_1', name: 'coder' }, { id: 'agent_2', name: 'writer' }] : [{ id: 'env_1', name: 'cloud' }] }))
  })
  await new Promise<void>(resolve => claude!.listen(0, '127.0.0.1', resolve))
  await writeFile(join(folder, '.env'), 'OTHER=1')
  await sit([[/its token/, 'good-token'], [/besides you/, '1'], [/what does it speak for/, '1'], [/anthropic api key/, 'wrong'], [/anthropic api key/, 'claude-key'], [/which agent/, 'writer']], { claude: `http://127.0.0.1:${(claude.address() as AddressInfo).port}` })
  expect(await file('.env')).toBe('OTHER=1\nBUILDER_BOT_DISCORD_TOKEN=good-token\nANTHROPIC_API_KEY=claude-key\n')
  expect(await file('kaskord.yaml')).toMatch(/claude:\n\s+agent: agent_2\n\s+environment: env_1\n\s+key: \$\{ANTHROPIC_API_KEY\}/)
  await expect(readConfig(await file('kaskord.yaml'), { BUILDER_BOT_DISCORD_TOKEN: 'x', ANTHROPIC_API_KEY: 'y' })).resolves.toHaveLength(1)
})

it('writes configs for the others that kaskord can read', async () => {
  const start: [RegExp, string][] = [[/its token/, 'good-token'], [/besides you/, '1']]
  const env = { BUILDER_BOT_DISCORD_TOKEN: 'x', LANGSMITH_API_KEY: 'x', MDA_INGRESS_SECRET: 'x', WARP_FACTORY_KEY: 'x' }
  for (const answers of [
    [[/speak for/, '2'], [/its address/, 'https://x.example'], [/graph or assistant/, ''], [/let you in/, '1'], [/the key/, 'k']],
    [[/speak for/, '2'], [/its address/, 'https://x.example'], [/graph or assistant/, 'helper'], [/let you in/, '2'], [/the secret/, 's']],
    [[/speak for/, '3'], [/factory's id/, 'f'], [/factory's key/, 'k']],
  ] as [RegExp, string][][]) {
    await sit([...start, ...answers])
    await expect(readConfig(await file('kaskord.yaml'), env)).resolves.toHaveLength(1)
    await rm(join(folder, 'kaskord.yaml')); await rm(join(folder, '.env'))
  }
})

it('never writes over what is there', async () => {
  await writeFile(join(folder, '.env'), 'BUILDER_BOT_DISCORD_TOKEN=old\n')
  await expect(sit([[/its token/, 'good-token'], [/besides you/, '1'], [/what does it speak for/, '4']])).rejects.toThrow('BUILDER_BOT_DISCORD_TOKEN is already in .env')
  await expect(file('kaskord.yaml')).rejects.toThrow('ENOENT')
  expect(await file('.env')).toBe('BUILDER_BOT_DISCORD_TOKEN=old\n')
  await writeFile(join(folder, 'kaskord.yaml'), 'mine')
  await expect(sit([])).rejects.toThrow('there is already a kaskord.yaml here')
  expect(await file('kaskord.yaml')).toBe('mine')
})
