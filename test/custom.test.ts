import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DiscordBot } from '../src/bot.ts'
import { readConfig } from '../src/config.ts'
import { channel, FakeDiscord, guild, helpers, me, until } from './discord.ts'

const user = (id: string, username: string, name = username) => ({ id, username, global_name: name, discriminator: '0', avatar: null })
const mia = user('200000000000000001', 'mia'), zoe = user('200000000000000008', 'zoe.k', 'mia'), eve = user('200000000000000009', 'eve')
type Any = Record<string, any>
const source = (file: string, more = '') => `
bots:
  builder:
    token: x
    channels: ["${channel}"]
    people: { mia: "${mia.id}" }
    owner: mia
    ${more}
    agent: { custom: { file: ${file}, colours: [red, blue] } }
`
let discord: FakeDiscord, bot: DiscordBot | undefined
const launch = async (more = '', channels = `"${channel}"`) => {
  // The file from the guide. It is found next to the config.
  const config = source('./agent.mjs', more).replace(`"${channel}"`, channels)
  bot = new DiscordBot((await readConfig(config, {}, 'examples'))[0]!, { rest: { api: discord.api } })
  await bot.start()
}
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  discord = new FakeDiscord()
  await discord.listen()
})
afterEach(async () => { await bot?.stop(); bot = undefined; await discord.close(); vi.restoreAllMocks() })
const ask = (from: Any, text: string) => discord.say(from, channel, `<@${me}> ${text}`).id as string
const find = (where: string, text: string | RegExp) => until(`"${text}"`, () => discord.in(where).findLast(message => message.author.bot && discord.text(message).match(text)))

it('runs an agent from a file, with its own settings', async () => {
  await launch()
  const thread = ask(mia, 'paint the door')
  const question = await find(thread, /which colour/)
  expect(discord.buttons(question).map(button => button.label)).toEqual(['red', 'blue', 'something else'])
  discord.click(mia, question, 'blue')
  await find(thread, 'painted it blue.')
  discord.say(mia, thread, 'looks good')
  await find(thread, 'mia said: looks good')
})

it('says what is wrong with such a file', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'kaskord-'))
  const attempt = async (name: string, code: string) => { await writeFile(join(folder, name), code); return readConfig(source(`./${name}`), {}, folder) }
  await expect(readConfig(source('./nowhere.js'), {}, folder)).rejects.toThrow('could not load ./nowhere.js')
  await expect(attempt('a.mjs', 'export const agent = {}')).rejects.toThrow('the default export of ./a.mjs has to be a function')
  await expect(attempt('b.mjs', 'export default () => ({ every: 1, start() {}, send() {}, answer() {}, stop() {}, read() {} })')).rejects.toThrow('the agent in ./b.mjs is missing: find, waiting, settle')
  await rm(folder, { recursive: true })
})

describe('with a role', () => {
  const roles = `roles: { crew: "${helpers}" }`
  beforeEach(() => { discord.roles.set(zoe.id, [helpers]) })

  it('lets everyone who has it ask, answer and see the overview, under their username', async () => {
    await launch(roles)
    const thread = ask(zoe, 'hello')
    // Her display name is mia, too. The agent must not take her for the mia on the list.
    await find(thread, 'zoe.k said: hello')
    discord.say(zoe, thread, 'now paint it')
    const question = await find(thread, /which colour/)
    expect(discord.text(question)).toContain(`<@${zoe.id}> <@${mia.id}>`)
    discord.click(zoe, question, 'red')
    await find(thread, 'painted it red.')
    expect(discord.text(question)).toContain('zoe.k: red')
    discord.command(zoe, 'builder')
    await until('the overview', () => discord.private.some(message => /nothing is running|waiting/.test(message.content)))
    discord.say(zoe, thread, 'tell @zoe.k')
    await find(thread, `zoe.k said: tell <@${zoe.id}>`)
  })

  it('turns away everyone else, also someone who just lost it', async () => {
    await launch(roles)
    ask(eve, 'hello')
    await find(channel, 'ask mia to add you.')
    const thread = ask(zoe, 'paint it')
    const question = await find(thread, /which colour/)
    discord.roles.delete(zoe.id)
    discord.click(zoe, question, 'red')
    await until('a refusal', () => discord.private.some(message => message.content === 'ask mia to add you.'))
    discord.say(zoe, thread, 'red')
    discord.click(mia, question, 'blue')
    await find(thread, 'painted it blue.')
    expect(discord.said(thread).join()).not.toContain('red.')
  })

  it('never gives someone a name from the list', async () => {
    const twin = user('200000000000004711', 'Mia')
    discord.roles.set(twin.id, [helpers])
    await launch(roles)
    await find(ask(twin, 'hello'), 'Mia-4711 said: hello')
  })

  it('can be meant for one channel only', async () => {
    await launch(roles, `{ id: "${channel}", people: [mia] }`)
    ask(zoe, 'hello')
    await find(channel, 'ask mia to add you.')
  })

  it('lets in the whole server with the id of the server', async () => {
    await launch(`roles: { all: "${guild}" }`)
    await find(ask(eve, 'hello'), 'eve said: hello')
  })

  it('says so when there is no such role', async () => {
    const log = vi.spyOn(console, 'error')
    await launch(`roles: { crew: "${guild.replace('1', '9')}" }`)
    expect(log.mock.calls.flat().join()).toContain('there is no role')
  })
})
