import { parse } from 'yaml'
import { z } from 'zod'
import type { Agent, Person } from './agent.ts'
import { ClaudeAgent, claudeConfig } from './agents/claude.ts'
import { customAgent, customConfig } from './agents/custom.ts'
import { LangsmithAgent, langsmithConfig } from './agents/langsmith.ts'
import { WarpAgent, warpConfig } from './agents/warp.ts'
import { decideConfig, Decider } from './decide.ts'

const snowflake = z.string({ error: 'put discord ids in quotes' }).regex(/^\d{15,20}$/, 'not a discord id')
/** What a bot does in a channel. A plain id is a channel without rules of its own. */
const placeSchema = z.preprocess(channel => typeof channel === 'object' ? channel : { id: channel }, z.strictObject({
  id: snowflake,
  /** Who can use the bot here, by the names in `people` and `roles`. All of them when left out. */
  people: z.array(z.string()).min(1).optional(),
  /** Answer a tag in a thread the bot didn't open. It gets what was said there. */
  inside_threads: z.boolean().default(false),
  /** Also read what other bots said here. */
  hear_bots: z.boolean().default(false),
  /** Another of its channels, where the threads for what is asked here go. */
  open_in: snowflake.optional(),
  /** Leave out what people say to each other in its threads here. How is in `decide`, next to `bots`. */
  decide: z.boolean().default(false),
  /** What it takes here when nobody tags a bot. The model that decides picks one bot, or nobody. */
  untagged: z.string().min(1).optional(),
}))
const botSchema = z.strictObject({
  token: z.string().min(1),
  /** Where people can ask. The first one also gets work that needs a person but did not start in discord. */
  channels: z.array(placeSchema).min(1),
  people: z.record(z.string().min(1), snowflake).refine(people => Object.keys(people).length > 0, 'add at least one person'),
  /** Everyone with one of these discord roles can use it as well. */
  roles: z.record(z.string().min(1), snowflake).default({}),
  owner: z.string(),
  /** What to turn into links, such as ticket names. The key is a pattern, and the address can use its groups as $1 and $2, or all of it as $&. */
  links: z.record(z.string().min(1), z.string().startsWith('https://')).default({})
    .refine(links => Object.keys(links).every(pattern => { try { return !!new RegExp(pattern) } catch { return false } }), 'not a valid pattern'),
  agent: z.strictObject({ claude: claudeConfig.optional(), langsmith: langsmithConfig.optional(), warp: warpConfig.optional(), custom: customConfig.optional() })
    .refine(agent => Object.values(agent).filter(Boolean).length === 1, 'needs exactly one of claude, langsmith, warp and custom'),
}).refine(bot => bot.owner in bot.people, { error: 'the owner has to be in people', path: ['owner'] })
  .refine(bot => Object.keys(bot.roles).every(name => !(name in bot.people)), { error: 'a role needs a name that nobody in people has', path: ['roles'] })
  .refine(bot => bot.channels.every(place => place.people?.every(name => name in bot.people || name in bot.roles) ?? true), { error: 'a channel can only name someone from people or roles', path: ['channels'] })
  .refine(bot => bot.channels.every(place => !place.open_in || bot.channels.some(other => other.id === place.open_in && !other.open_in)), { error: 'open_in has to be another of its channels, and one that keeps its own threads', path: ['channels'] })
  .refine(({ agent: { warp }, people }) => !warp?.owner_key_for.length || (warp.owner_key && warp.owner_key_for.every(name => name in people)), { error: 'owner_key_for needs an owner_key, and can only name someone from people', path: ['agent', 'warp', 'owner_key_for'] })
const configSchema = z.strictObject({ decide: decideConfig.optional(), bots: z.record(z.string().regex(/^[a-z0-9_-]{1,32}$/, 'use a-z, 0-9, _ and -'), botSchema) })
  .refine(config => config.decide || !Object.values(config.bots).some(bot => bot.channels.some(place => place.decide || place.untagged)), { error: 'a channel uses decide or untagged, so the model and its key have to be here, next to bots', path: ['decide'] })

export type Place = z.infer<typeof placeSchema>
export type Role = { id: string; name: string }
export type Bot = { name: string; token: string; channels: Place[]; people: Person[]; roles: Role[]; links: Record<string, string>; agent: Agent; decide?: Decider | undefined }

/** `folder` is where the config is, because the files it names are next to it. */
export async function readConfig(source: string, env: Record<string, string | undefined>, folder = '.'): Promise<Bot[]> {
  const missing = new Set<string>()
  const fill = (value: unknown): unknown => {
    if (typeof value === 'string') return value.replace(/\$\{(\w+)\}/g, (_, name: string) => env[name] || (missing.add(name), ''))
    if (Array.isArray(value)) return value.map(fill)
    return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fill(entry)])) : value
  }
  // Fill the values in after parsing, so a secret can never change the shape of the file.
  const filled = fill(parse(source))
  if (missing.size) throw new Error(`missing from the environment: ${[...missing].join(', ')}`)
  const result = configSchema.safeParse(filled)
  if (!result.success) throw new Error(`the config is not right:\n${z.prettifyError(result.error)}`)
  const takers: Record<string, Record<string, string>> = {}
  for (const [name, { channels }] of Object.entries(result.data.bots)) for (const { id, untagged } of channels) if (untagged) (takers[id] ??= {})[name] = untagged
  const decide = result.data.decide && new Decider(result.data.decide, takers)
  return Promise.all(Object.entries(result.data.bots).map(async ([name, { token, channels, links, ...bot }]) => ({
    name, token, channels, links, decide,
    people: Object.entries(bot.people).map(([person, id]) => ({ id, name: person, owner: person === bot.owner })),
    roles: Object.entries(bot.roles).map(([role, id]) => ({ id, name: role })),
    agent: bot.agent.claude ? new ClaudeAgent(bot.agent.claude, name) : bot.agent.langsmith ? new LangsmithAgent(bot.agent.langsmith, name) : bot.agent.warp ? new WarpAgent(bot.agent.warp) : await customAgent(bot.agent.custom!, name, folder),
  })))
}
