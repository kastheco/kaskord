import { existsSync } from 'node:fs'
import { appendFile, copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PermissionsBitField } from 'discord.js'
import { stringify } from 'yaml'
import { z } from 'zod'
import { request, RequestError } from './agent.ts'
import { permissions } from './bot.ts'

/** How it talks to whoever sits in front of it. */
export type Talk = { say(text: string): void; ask(text: string, secret?: boolean): Promise<string> }
type Options = { folder?: string; discord?: string; claude?: string; pause?: number }

const guide = 'https://github.com/kastheco/kaskord/blob/main/docs/guide.md'
const user = z.object({ id: z.string(), username: z.string() })
const appSchema = z.object({ id: z.string(), flags: z.number().default(0), owner: user, team: z.object({ owner_user_id: z.string(), members: z.array(z.object({ user })) }).nullish() })
const namedSchema = z.array(z.object({ id: z.string(), name: z.string() }))
/** Discord's switches for what a bot may read. An app can turn on its own. */
const canRead = 1 << 18 | 1 << 19, others = 1 << 13 | 1 << 15
const refused = (error: unknown, ...statuses: number[]) => error instanceof RequestError && statuses.includes(error.status)

/** Makes a bot out of a discord token and a few answers, and writes the config for it. */
export async function init({ say, ask }: Talk, { folder = '.', discord = 'https://discord.com/api/v10', claude = 'https://api.anthropic.com', pause = 3000 }: Options = {}) {
  const config = join(folder, 'kaskord.yaml')
  if (existsSync(config)) throw new Error(`there is already a kaskord.yaml here. how to add another bot to it: ${guide}#the-config`)
  const needed = async (text: string, secret = false) => { for (;;) { const answer = (await ask(text, secret)).trim(); if (answer) return answer } }
  const choose = async <T extends { name: string }>(text: string, options: T[]): Promise<T> => {
    if (options.length === 1) { say(`${text} ${options[0]!.name}`); return options[0]! }
    say(`\n${text}\n${options.map(({ name }, index) => `  ${index + 1}. ${name}`).join('\n')}`)
    for (;;) {
      const answer = await needed('> ')
      const found = options[Number(answer) - 1] ?? options.find(({ name }) => name.toLowerCase() === answer.toLowerCase())
      if (found) return found
      say(`a number from 1 to ${options.length}.`)
    }
  }

  // ---- the bot
  say('make an app at https://discord.com/developers/applications and give it a name and a face.\nthen, under bot, press reset token and copy it.\n')
  let token = '', app: z.infer<typeof appSchema> | undefined
  const call = (path: string, method = 'GET', body?: unknown) => request(`${discord}${path}`, { method, headers: { authorization: `Bot ${token}` }, ...(body === undefined ? {} : { body }) })
  while (!app) {
    token = await needed('its token (nothing shows while you paste): ', true)
    app = await call('/applications/@me').then(found => appSchema.parse(found), error => { if (!refused(error, 401)) throw error; say("discord doesn't know that token. copy it again."); return undefined })
  }
  const me = user.parse(await call('/users/@me'))
  const name = me.username.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'helper'
  say(`\nhi, ${me.username}.`)
  if (!(app.flags & canRead)) await call('/applications/@me', 'PATCH', { flags: app.flags & others | 1 << 19 }).catch(async () => { await ask('under bot, turn on message content intent, and press enter. ') })

  // ---- where it works
  const servers = async () => namedSchema.parse(await call('/users/@me/guilds'))
  let guilds = await servers()
  if (!guilds.length) {
    say(`\nopen this to add it to your server. i'll wait here.\nhttps://discord.com/oauth2/authorize?client_id=${app.id}&scope=bot+applications.commands&permissions=${new PermissionsBitField(permissions).bitfield}`)
    while (!guilds.length) { await new Promise(resolve => setTimeout(resolve, pause)); guilds = await servers() }
  }
  const guild = await choose('which server?', guilds)
  const channels = z.array(z.object({ id: z.string(), name: z.string(), type: z.number(), position: z.number().default(0) })).parse(await call(`/guilds/${guild.id}/channels`)).filter(({ type }) => type === 0).sort((a, b) => a.position - b.position)
  if (!channels.length) throw new Error(`${guild.name} has no text channel yet. make one and start again.`)
  let channel
  while (!channel) {
    const picked = await choose('where can people tag it?', channels)
    channel = await call(`/channels/${picked.id}/messages?limit=1`).then(() => picked, error => { if (!refused(error, 403)) throw error; return undefined })
    if (!channel) await ask(`it can't see #${picked.name}. add it in the channel's settings under permissions, and press enter. `)
  }
  const owner = app.team?.members.find(member => member.user.id === app!.team!.owner_user_id)?.user ?? app.owner
  const everyone = (await choose(`who can use it, besides you (${owner.username})?`, [{ name: 'nobody yet' }, { name: `everyone in ${guild.name}` }])).name !== 'nobody yet'

  // ---- what it speaks for
  const secrets: Record<string, string> = { [`${name.toUpperCase().replace(/-/g, '_')}_DISCORD_TOKEN`]: token }
  const keep = (key: string, value: string) => { secrets[key] = value; return `\${${key}}` }
  const agents: { name: string; make(): Promise<object> }[] = [
    { name: 'a claude managed agent (untested)', make: async () => {
      let key = '', found: z.infer<typeof namedSchema>[] | undefined
      const list = async (path: string) => z.object({ data: namedSchema }).parse(await request(`${claude}/v1/${path}?limit=100`, { headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'managed-agents-2026-04-01' } })).data
      while (!found) {
        key = await needed('your anthropic api key: ', true)
        found = await Promise.all([list('agents'), list('environments')]).catch(error => { if (!refused(error, 401, 403)) throw error; say("anthropic doesn't take that key. copy it again."); return undefined })
      }
      const [all, places] = found as [z.infer<typeof namedSchema>, z.infer<typeof namedSchema>]
      if (!all.length || !places.length) throw new Error('that key has no agent and environment yet. how to make them: https://platform.claude.com/docs/en/managed-agents/quickstart')
      return { claude: { agent: (await choose('which agent?', all)).id, environment: (await choose('which environment?', places)).id, key: keep('ANTHROPIC_API_KEY', key) } }
    } },
    { name: 'a langsmith agent, or any langgraph server', make: async () => {
      const url = await needed('its address: ')
      const assistant = (await ask('the name of the graph or assistant (agent): ')).trim() || 'agent'
      const door = await choose('how does it let you in?', [{ name: 'a langsmith api key' }, { name: 'a secret, for managed agents with auth: "backend"' }, { name: "it doesn't ask" }])
      return { langsmith: { url, assistant, ...(door.name.includes('api key') ? { api_key: keep('LANGSMITH_API_KEY', await needed('the key: ', true)) } : door.name.includes('secret') ? { secret: keep('MDA_INGRESS_SECRET', await needed('the secret: ', true)) } : {}) } }
    } },
    { name: 'a warp factory', make: async () => ({ warp: { factory: await needed("the factory's id, from its web address: "), key: keep('WARP_FACTORY_KEY', await needed("the factory's key: ", true)) } }) },
    { name: 'something else. i get a small example to try and change', make: async () => {
      if (!existsSync(join(folder, 'agent.mjs'))) await copyFile(new URL('../examples/agent.mjs', import.meta.url), join(folder, 'agent.mjs'))
      return { custom: { file: './agent.mjs', colours: ['red', 'blue'] } }
    } },
  ]
  const agent = await (await choose('what does it speak for?', agents)).make()

  // ---- written down
  const person = owner.username
  // A name that is in there already may belong to something else.
  const env = join(folder, '.env'), before = existsSync(env) ? await readFile(env, 'utf8') : ''
  const taken = Object.keys(secrets).filter(key => new RegExp(`^(?:export )?${key}=`, 'm').test(before))
  if (taken.length) throw new Error(`${taken.join(' and ')} ${taken.length > 1 ? 'are' : 'is'} already in .env. rename ${taken.length > 1 ? 'them' : 'it'} or take ${taken.length > 1 ? 'them' : 'it'} out, and start again.`)
  await appendFile(env, `${before && !before.endsWith('\n') ? '\n' : ''}${Object.entries(secrets).map(([key, value]) => `${key}=${value}\n`).join('')}`, { mode: 0o600 })
  const written = stringify({ bots: { [name]: {
    token: `\${${Object.keys(secrets)[0]}}`, channels: [channel.id], people: { [person]: owner.id }, ...(everyone ? { roles: { everyone: guild.id } } : {}), owner: person, agent,
  } } }, { lineWidth: 0 })
  await writeFile(config, `# everything else it can do: ${guide}#the-config\n${written}`, { flag: 'wx' })
  say(`\nwrote kaskord.yaml, and the secrets to .env. ${existsSync(join(folder, '.git')) && !/^\.env$/m.test(await readFile(join(folder, '.gitignore'), 'utf8').catch(() => '')) ? 'put .env in your .gitignore.' : 'keep .env to yourself.'}`)
  say(`it's starting. in #${channel.name}, write: @${me.username} hello\nnext time, npx kaskord is all you need.\n`)
}
