import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'

export const guild = '100000000000000001', channel = '100000000000000002', me = '100000000000000003', helpers = '100000000000000004'
export const me2 = '100000000000000033'
/** The roles discord makes for the two bots. */
export const role = '100000000000000005', role2 = '100000000000000006'
type Any = Record<string, any>
/** Enough of discord's real protocol to run the real discord.js against it, and to act as a person. */
export class FakeDiscord {
  readonly channels = new Map<string, Any>([[channel, { id: channel, type: 0, guild_id: guild, name: 'work', position: 0, permission_overwrites: [] }]])
  readonly messages = new Map<string, Any[]>()
  readonly reactions = new Map<string, Set<string>>()
  readonly private: Any[] = []
  /** Channels where the bot showed that it is typing. */
  readonly typing = new Set<string>()
  /** The roles people have, by their id. */
  readonly roles = new Map<string, string[]>()
  /** Who wrote something, by their id. */
  private readonly users = new Map<string, Any>()
  /** Messages the bot may not react to. */
  readonly untouchable = new Set<string>()
  modal?: Any
  commands: Any[] = []
  requests: string[] = []
  refuse = false
  lag = 0
  /** What the bot uploaded, by the id of the file. */
  readonly uploads = new Map<string, Buffer>()
  /** Whether the bot may attach files, and how big one can be. */
  mayAttach = true
  limit = 20 * 1024 * 1024
  /** How many uploads fail before one works, and how long each one takes. */
  broken = 0
  slow = 0
  /** The app behind the bot, and the servers it is in. */
  app: Any = { id: me, flags: 0, owner: { id: '200000000000000001', username: 'mia' } }
  guilds: Any[] = [{ id: guild, name: 'team' }]
  /** Channels the bot can't look into. */
  readonly closed = new Set<string>()
  private sockets = new Set<WebSocket>()
  private seq = 0
  private last = BigInt(Date.now() - 1420070400000) << 22n
  // A bot that stops in the middle of an upload hangs up.
  private http = createServer((req, res) => void this.serve(req, res).catch(error => { if (!req.destroyed) throw error }))
  private ws = new WebSocketServer({ server: this.http })
  async listen() {
    await new Promise<void>(resolve => this.http.listen(0, '127.0.0.1', resolve))
    this.ws.on('connection', socket => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }))
      socket.on('message', raw => {
        const { op, d } = JSON.parse(String(raw))
        if (op === 1) socket.send(JSON.stringify({ op: 11 }))
        if (op !== 2) return
        if (this.refuse) return socket.close(4014, 'Disallowed intent(s).')
        const who = this.who(d.token)
        this.dispatch('READY', { v: 10, user: who, guilds: [{ id: guild, unavailable: true }], session_id: 's', resume_gateway_url: this.wsUrl, application: { id: who.id, flags: 0 } }, socket)
        this.dispatch('GUILD_CREATE', { id: guild, name: 'team', owner_id: '1', roles: [[guild, '@everyone'], [helpers, 'helpers'], [role, 'builder', me], [role2, 'ideas', me2]].map(([id, name, bot], position) => ({ id, name, permissions: '0', position, color: 0, ...(bot ? { tags: { bot_id: bot } } : {}) })), emojis: [], stickers: [], features: [], member_count: 2, members: [], channels: [...this.channels.values()].filter(c => c.type === 0), threads: [...this.channels.values()].filter(c => c.type === 11), presences: [], voice_states: [], stage_instances: [], guild_scheduled_events: [], soundboard_sounds: [] }, socket)
      })
    })
  }
  get port() { return (this.http.address() as AddressInfo).port }
  get api() { return `http://127.0.0.1:${this.port}/api` }
  private get wsUrl() { return `ws://127.0.0.1:${this.port}` }
  close() { for (const socket of this.sockets) socket.terminate(); this.ws.close(); this.http.closeAllConnections(); return new Promise(resolve => this.http.close(resolve)) }
  who(token = '') { return /y$/.test(token) ? this.user(me2, 'ideas', true) : this.user(me, 'builder', true) }
  /** Ids carry their time. */
  id() {
    const now = BigInt(Date.now() - 1420070400000) << 22n
    return String(this.last = now > this.last ? now : this.last + 4194304n)
  }
  user(id: string, username: string, bot = false) { return { id, username, global_name: username, discriminator: '0', avatar: null, bot } }
  dispatch(t: string, d: Any, only?: WebSocket) { for (const socket of only ? [only] : this.sockets) socket.send(JSON.stringify({ op: 0, t, s: ++this.seq, d })) }

  // ---- what a test can see
  in(id: string) { return this.messages.get(id) ?? [] }
  get threads() { return [...this.channels.values()].filter(c => c.type === 11) }
  buttons(message: Any): Any[] { return (message.components ?? []).flatMap((part: Any) => [...part.components ?? [], ...(part.accessory ? [part.accessory] : [])]) }
  text(message: Any): string { return [message.content, ...(message.components ?? []).flatMap((part: Any) => [part.content, ...(part.components ?? []).map((inner: Any) => inner.content)])].filter(Boolean).join('\n') }
  /** What the bot shows in a thread, without the grey line about its thinking. */
  said(id: string) { return this.in(id).filter(message => message.author.bot && message.components?.[0]?.id !== 100).map(message => this.text(message)) }
  /** The files the bot posted in a thread, with what is in them. */
  files(id: string): Record<string, string>[] { return this.in(id).filter(message => message.author.bot && message.attachments.length).map(message => Object.fromEntries(message.attachments.map((file: Any) => [file.filename, this.uploads.get(file.id)!.toString()]))) }
  thinking(id: string) { return this.in(id).findLast(message => message.components?.[0]?.id === 100) }
  marks(message: string) { return [...this.reactions.get(message) ?? []].join('') }
  // ---- what a person can do
  erase(where: string, id: string) { this.messages.set(where, this.in(where).filter(message => message.id !== id)) }
  /** Something the bot put in the channel by itself, without kaskord. */
  own(content: string) { return this.save(channel, { content, author: this.user(me, 'builder', true) }) }
  /** The reply button, with the ping turned off. */
  answer(author: Any, message: Any, content: string) { return this.say(author, message.channel_id, content, { message_reference: { message_id: message.id, channel_id: message.channel_id, guild_id: guild }, referenced_message: message }) }
  /** Someone opens a thread under a message. */
  branch(author: Any, message: Any, under = channel) {
    const thread = { id: message.id, type: 11, guild_id: guild, parent_id: under, owner_id: author.id, name: 'a thread', message_count: 0, member_count: 1, rate_limit_per_user: 0, thread_metadata: { archived: false, auto_archive_duration: 10080, archive_timestamp: new Date().toISOString(), locked: false } }
    this.channels.set(thread.id, thread); this.dispatch('THREAD_CREATE', { ...thread, newly_created: true })
    return thread.id as string
  }
  /** Someone puts an emoji on a message, or takes it away. */
  emote(user: Any, message: Any, name: string, gone = false) {
    this.dispatch(`MESSAGE_REACTION_${gone ? 'REMOVE' : 'ADD'}`, { user_id: user.id, channel_id: message.channel_id, message_id: message.id, guild_id: guild, emoji: { id: null, name }, burst: false, type: 0, ...(gone ? {} : { member: { user, ...this.member(user) } }) })
  }
  drop(thread: string) { const gone = this.channels.get(thread)!; this.channels.delete(thread); this.dispatch('THREAD_DELETE', { id: gone.id, guild_id: guild, parent_id: gone.parent_id, type: 11 }) }
  say(author: Any, where: string, content: string, extra: Any = {}) {
    const message = this.save(where, { content, author, ...extra })
    this.dispatch('MESSAGE_CREATE', { ...message, member: this.member(author) })
    return message
  }
  click(user: Any, message: Any, label: string) {
    const button = this.buttons(message).find(part => part.label === label)
    if (!button) throw new Error(`no button "${label}" in ${this.text(message)} [${this.buttons(message).map(part => part.label).join(', ')}]`)
    this.interact(user, 3, message, { custom_id: button.custom_id, component_type: 2 })
  }
  choose(user: Any, message: Any, values: string[]) { this.interact(user, 3, message, { custom_id: this.buttons(message).find(part => part.type === 3)!.custom_id, component_type: 3, values }) }
  submit(user: Any, message: Any, values: unknown[]) {
    const { custom_id, components } = this.modal!
    this.interact(user, 5, message, { custom_id, components: components.map((label: Any, index: number) => ({ type: 18, id: index, component: { type: label.component.type, id: index + 50, custom_id: label.component.custom_id, ...(label.component.type === 22 || label.component.type === 3 ? { values: values[index] } : { value: values[index] }) } })) })
  }
  command(user: Any, name: string) { this.interact(user, 2, undefined, { id: '9', name, type: 1 }, channel) }
  private interact(user: Any, type: number, message: Any | undefined, data: Any, where = message!.channel_id) {
    const id = this.id()
    this.dispatch('INTERACTION_CREATE', { id, application_id: me, type, token: id, version: 1, guild_id: guild, channel_id: where, channel: this.channels.get(where), member: { user, permissions: '0', ...this.member(user) }, data, locale: 'en-US', entitlements: [], authorizing_integration_owners: {}, attachment_size_limit: 1, app_permissions: '0', ...(message ? { message } : {}) })
  }

  private member(user: Any) { return { roles: this.roles.get(user.id) ?? [], joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0 } }
  private whole(message: Any, viewer = me) {
    return { ...message, flags: (message.flags ?? 0) | (this.channels.has(message.id) ? 32 : 0), reactions: [...this.reactions.get(message.id) ?? []].map(entry => entry.includes('|') ? entry.split('|') : [me, entry]).map(([by, name]) => ({ emoji: { id: null, name }, count: 1, count_details: { burst: 0, normal: 1 }, burst_colors: [], me: by === viewer, me_burst: false })) }
  }
  private save(where: string, body: Any) {
    const id = this.id()
    const message = { id, channel_id: where, guild_id: guild, content: '', components: [], embeds: [], attachments: [], mentions: [...String(body.content ?? '').matchAll(/<@(\d+)>/g)].map(match => this.user(match[1]!, 'x', match[1] === me || match[1] === me2)), mention_roles: [], mention_everyone: false, pinned: false, tts: false, type: 0, timestamp: new Date().toISOString(), edited_timestamp: null, ...body }
    this.messages.set(where, [...this.in(where), message])
    this.users.set(body.author.id, body.author)
    if (this.channels.has(where)) this.channels.get(where)!.last_message_id = message.id
    return message
  }
  private async serve(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, 'http://x')
    const path = decodeURIComponent(url.pathname.replace(/^\/api\/v10/, ''))
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const type = req.headers['content-type'] ?? ''
    const form = type.startsWith('multipart/') ? await new Response(Buffer.concat(chunks), { headers: { 'content-type': type } }).formData() : undefined
    const raw = form ? String(form.get('payload_json') ?? '{}') : Buffer.concat(chunks).toString()
    const body: Any = raw.startsWith('{') || raw.startsWith('[') ? JSON.parse(raw) : {}
    const bot = this.who(String(req.headers.authorization ?? ''))
    const files = [...form?.values() ?? []].filter(value => typeof value !== 'string')
    this.requests.push(`${req.method} ${path}`)
    const send = (value: unknown, status = 200) => { res.writeHead(status, value === undefined ? {} : { 'content-type': 'application/json' }); res.end(value === undefined ? undefined : JSON.stringify(value)) }
    const at = (pattern: RegExp, method = 'GET') => req.method === method ? path.match(pattern) : null
    let m: RegExpMatchArray | null
    if (at(/^\/gateway\/bot$/)) return send({ url: this.wsUrl, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } })
    if (path.startsWith('/applications/@me') || path.startsWith('/users/@me')) {
      if (req.headers.authorization !== 'Bot good-token') return send({ message: '401: Unauthorized', code: 0 }, 401)
      if (at(/^\/applications\/@me$/, 'PATCH')) this.app.flags = body.flags
      return send(path === '/applications/@me' ? this.app : path === '/users/@me' ? this.user(me, 'Builder Bot', true) : this.guilds)
    }
    if (at(/^\/guilds\/\d+\/channels$/)) return send([...this.channels.values()])
    if ((m = at(/^\/users\/(\d+)$/))) return send(this.user(m[1]!, 'x'))
    if ((m = at(/^\/guilds\/\d+\/members\/(\d+)$/))) return send({ user: this.users.get(m[1]!) ?? this.user(m[1]!, 'x'), ...this.member({ id: m[1]! }) })
    if ((m = at(/^\/channels\/(\d+)\/messages$/)) && this.closed.has(m[1]!)) return send({ message: 'Missing Access', code: 50001 }, 403)
    if (at(/^\/applications\/\d+\/guilds\/\d+\/commands$/, 'PUT')) { this.commands = body as Any[]; return send(this.commands.map(command => ({ id: this.id(), application_id: me, version: '1', default_member_permissions: null, ...command }))) }
    if ((m = at(/^\/channels\/(\d+)$/))) return this.channels.has(m[1]!) ? send(this.channels.get(m[1]!)) : send({ message: 'Unknown Channel', code: 10003 }, 404)
    if (at(/^\/guilds\/\d+\/threads\/active$/)) return send({ threads: this.threads, members: [] })
    if (at(/threads\/archived\/public$/)) return send({ threads: [], members: [], has_more: false })
    if ((m = at(/^\/channels\/(\d+)\/messages\/(\d+)\/threads$/, 'POST'))) {
      if (!this.in(m[1]!).some(message => message.id === m![2])) return send({ message: 'Unknown Message', code: 10008 }, 404)
      if (this.channels.has(m[2]!)) return send({ message: 'A thread has already been created for this message', code: 160004 }, 400)
      const thread = { id: m[2]!, type: 11, guild_id: guild, parent_id: m[1], owner_id: bot.id, name: body.name, message_count: 0, member_count: 1, rate_limit_per_user: 0, thread_metadata: { archived: false, auto_archive_duration: 10080, archive_timestamp: new Date().toISOString(), locked: false } }
      this.channels.set(thread.id, thread); this.dispatch('THREAD_CREATE', { ...thread, newly_created: true }); return send(thread, 201)
    }
    if ((m = at(/^\/channels\/(\d+)\/typing$/, 'POST'))) { this.typing.add(m[1]!); return send(undefined, 204) }
    if ((m = at(/^\/channels\/(\d+)\/messages$/, 'POST'))) {
      const twin = body.enforce_nonce && this.in(m[1]!).find(message => message.nonce === body.nonce)
      if (files.length && this.slow) await new Promise(resolve => setTimeout(resolve, this.slow))
      // Nobody waits for it anymore.
      if (res.destroyed) return
      if (twin) return send(twin)
      if (files.length && this.broken > 0) { this.broken--; return send({ message: 'Internal Server Error', code: 0 }, 500) }
      if (files.length && !this.mayAttach) return send({ message: 'Missing Permissions', code: 50013 }, 403)
      if (files.some(file => file.size > this.limit)) return send({ message: 'Request entity too large', code: 40005 }, 413)
      if (!body.content && !body.components && !files.length) return send({ message: 'Cannot send an empty message', code: 50006 }, 400)
      const attachments = await Promise.all(files.map(async (file, index) => {
        const id = this.id()
        this.uploads.set(id, Buffer.from(await file.arrayBuffer()))
        // It changes the names that don't suit it.
        return { id, filename: file.name.replaceAll(' ', '_').replace(/[^\w.-]/g, ''), description: body.attachments?.[index]?.description, size: file.size, url: `https://cdn.example/${id}` }
      }))
      const message = this.save(m[1]!, { ...body, attachments, author: bot })
      // The bot hears its own messages, too.
      this.dispatch('MESSAGE_CREATE', message)
      return send(message)
    }
    if ((m = at(/^\/channels\/(\d+)\/messages$/))) {
      const after = url.searchParams.get('after'), before = url.searchParams.get('before'), limit = Number(url.searchParams.get('limit') ?? 50)
      let list = this.in(m[1]!).filter(message => (!after || BigInt(message.id) > BigInt(after)) && (!before || BigInt(message.id) < BigInt(before)))
      list = after ? list.slice(0, limit) : list.slice(-limit)
      return send([...list].reverse().map(message => this.whole(message, bot.id)))
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)$/))) {
      const message = this.in(m[1]!).find(other => other.id === m![2])
      if (!message) return send({ message: 'Unknown Message', code: 10008 }, 404)
      if (req.method === 'DELETE') { this.messages.set(m[1]!, this.in(m[1]!).filter(other => other !== message)); return send(undefined, 204) }
      if (req.method === 'PATCH') Object.assign(message, body)
      return send(this.whole(message, bot.id))
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/(.+)\/@me$/))) {
      const [, where, id, name] = m as unknown as [string, string, string, string]
      if (req.method === 'PUT' && this.lag) await new Promise(resolve => setTimeout(resolve, this.lag))
      if (this.untouchable.has(id)) return send({ message: 'Missing Permissions', code: 50013 }, 403)
      const set = this.reactions.get(id) ?? new Set(); this.reactions.set(id, set)
      const entry = bot.id === me ? name : `${bot.id}|${name}`
      if (req.method === 'PUT') { set.add(entry); this.emote(bot, { id, channel_id: where }, name) } else set.delete(entry)
      return send(undefined, 204)
    }
    if (at(/^\/interactions\/\d+\/\d+\/callback$/, 'POST')) { if (body.type === 9) this.modal = body.data; else if (body.type === 4) this.private.push(body.data); return send({ interaction: { id: '1', type: 3 } }) }
    if (/^\/webhooks\/\d+\/\d+/.test(path)) { this.private.push(body); return send(this.save('0', { ...body, author: this.user(me, 'builder', true) })) }
    return send({ message: `not faked: ${req.method} ${path}`, code: 0 }, 404)
  }
}

/** Enough of each to be taken for one. */
export const png = Buffer.from('\x89PNG\r\n\x1a\n a picture', 'latin1')
export const pdf = (more = '') => `%PDF-1.7\n${more}\nstartxref\n0\n%%EOF`
/** Something to attach to a message. */
export const attach = (filename: string, content: string | Buffer, content_type?: string, size = Buffer.byteLength(content)) => ({ id: String(Math.floor(Math.random() * 1e15)), filename, size, url: `data:application/octet-stream;base64,${Buffer.from(content).toString('base64')}`, ...(content_type ? { content_type } : {}) })

export async function until<T>(what: string, check: () => T | undefined | false | null | Promise<T | undefined | false | null>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error(`waited too long for: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}
