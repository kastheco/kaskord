import { spawn, type ChildProcess } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DiscordBot } from '../src/bot.ts'
import { readConfig } from '../src/config.ts'
import { attach, channel, FakeDiscord, guild, me, pdf, until } from './discord.ts'

const port = 20_000 + Math.floor(Math.random() * 20_000)
const url = `http://localhost:${port}`
let server: ChildProcess, discord: FakeDiscord, bot: DiscordBot
const mia = { id: '200000000000000001', username: 'mia', global_name: 'mia', discriminator: '0', avatar: null }
const ben = { ...mia, id: '200000000000000002', username: 'ben', global_name: 'ben' }
const project = '01a2aaaa-0000-7000-8000-000000000000'
const stranger = { ...mia, id: '200000000000000009', username: 'eve', global_name: 'eve' }
const config = (assistant: string) => `
bots:
  helper:
    token: \${TOKEN}
    channels: ["${channel}"]
    people: { mia: "${mia.id}", ben: "${ben.id}" }
    owner: mia
    agent: { langsmith: { url: "${url}", assistant: ${assistant} } }
`
const launch = async (assistant = 'agent') => {
  bot = new DiscordBot((await readConfig(config(assistant), { TOKEN: 'x' }))[0]!, { rest: { api: discord.api } })
  // For a while after a start, it waits for another copy. The behaviour is the same with a shorter wait.
  Object.assign(bot, { patience: 500 })
  await bot.start()
}

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  // The local server keeps its threads on disk between runs.
  await rm(new URL('.langgraph_api', import.meta.url), { recursive: true, force: true })
  server = spawn('npx', ['langgraphjs', 'dev', '--no-browser', '--no-reload', '-p', String(port), '-c', 'test/langgraph.json'], { stdio: 'ignore', detached: true })
  await until('the LangGraph server', () => fetch(`${url}/ok`).then(response => response.ok, () => false), 60_000)
}, 70_000)
afterAll(() => { try { process.kill(-server.pid!) } catch { /* already gone */ } })
beforeEach(async () => { discord = new FakeDiscord(); await discord.listen(); await launch() })
afterEach(async () => { await bot.stop(); await discord.close() })

const ask = async (text: string, from = mia) => {
  const { id } = discord.say(from, channel, `<@${me}> ${text}`)
  await until('eyes', () => discord.marks(id))
  return id as string
}
const find = (thread: string, text: string | RegExp) => until(`"${text}"`, () => discord.in(thread).findLast(message => discord.text(message).match(text)))

it('opens a thread, answers in it, and carries on when someone writes there', async () => {
  const thread = await ask('hello there')
  await find(thread, /you said: hello there/)
  // The first thing in the thread is what the agent says, with nothing attached to it.
  const first = discord.in(thread)[0]!
  expect(discord.text(first)).toMatch(/^you said: hello there\n\n— mia \(owner\), in discord:/)
  expect(first.components).toEqual([])
  await until('a check mark', () => discord.marks(thread) === '✅')
  const question = discord.say(ben, thread, 'and me')
  const second = await find(thread, /you said: and me/)
  expect(discord.text(second)).toContain('— ben, in discord:')
  expect(second.message_reference.message_id).toBe(question.id)
  await until('the eyes are gone', () => discord.marks(question.id) === '')
  expect(discord.in(thread).filter(message => discord.text(message).includes('you said: hello there'))).toHaveLength(1)
})

it('carries on after a restart, and says what it missed', async () => {
  const thread = await ask('hello there')
  await find(thread, /you said: hello there/)
  await bot.stop()
  const post = (path: string, body: object) => fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(response => response.json() as Promise<any>)
  const [conversation] = await post('/threads/search', { metadata: { discord: `https://discord.com/channels/${guild}/${channel}/${thread}` } })
  await post(`/threads/${conversation.thread_id}/runs/wait`, { assistant_id: 'agent', input: { messages: [{ role: 'user', content: 'while you were away' }] } })
  await launch()
  await find(thread, /you said: while you were away/)
  discord.say(ben, thread, 'still there?')
  await find(thread, /you said: still there\?/)
  expect(discord.in(thread).filter(message => message.author.bot).map(message => message.content.split('\n')[0])).toEqual(['you said: hello there', 'you said: while you were away', 'you said: still there?'])
}, 30_000)

it('asks for approval with buttons and resumes the paused agent', async () => {
  await bot.stop(); await launch('approver')
  const thread = await ask('refund this')
  const question = await find(thread, /refund/)
  expect(discord.text(question)).toBe(`<@${mia.id}> can i use refund?\n- amount: 12`)
  expect(discord.buttons(question).map(button => button.label)).toEqual(['approve', 'reject', 'something else'])
  discord.click(ben, question, 'approve')
  await find(thread, /results: refunded 12/)
  expect(discord.text(question)).toMatch(/\n-# ben: approve$/)
  expect(discord.buttons(question).map(button => [button.style, button.disabled])).toEqual([[3, true], [2, true], [2, true]])
})

it('turns a typed answer into a rejection with a reason', async () => {
  await bot.stop(); await launch('approver')
  const thread = await ask('refund this')
  const card = await find(thread, /refund/)
  discord.click(mia, card, 'something else')
  await until('a form', () => discord.modal)
  discord.submit(mia, card, ['too much'])
  const reply = discord.text(await find(thread, /results: /))
  expect(reply).toContain('too much')
  expect(reply).not.toContain('refunded')
})

it('takes several approvals in one form, and offers only what each one allows', async () => {
  await bot.stop(); await launch('approver')
  const thread = await ask('refund and email')
  const card = await find(thread, /2\. /)
  discord.click(mia, card, 'answer')
  const modal = await until('a form', () => discord.modal)
  expect(modal.components.map((part: any) => part.component.options?.map((option: any) => option.label))).toEqual([['approve', 'reject'], ['approve']])
  expect(modal.components.map((part: any) => part.component.type)).toEqual([21, 3])
  discord.submit(mia, card, ['1', ['0']])
  expect(discord.text(await find(thread, /results: /))).toMatch(/results: .*(reject|refund).*\| emailed ana/i)
})

it('shows what the agent does on the way as one grey line, apart from its answer', async () => {
  await bot.stop(); await launch('approver')
  const thread = await ask('find my order')
  await find(thread, /results: one order for ana/)
  expect(discord.said(thread)).toEqual(['results: one order for ana'])
  const line = discord.thinking(thread)!
  expect(discord.text(line)).toMatch(/^-# 💭 thought for \d+s$/)
  discord.click(ben, line, 'show')
  await until('the steps, for ben only', () => discord.private.some(message => message.content === 'let me look that up.\n-# search orders'))
})

it('takes an answer typed in the thread', async () => {
  const thread = await ask('pick a colour')
  await find(thread, /which colour/)
  discord.say(mia, thread, 'Blue')
  await find(thread, /got "blue"/)
})

it('picks up open questions after a restart without repeating anything', async () => {
  const thread = await ask('pick a colour')
  await find(thread, /which colour/)
  await until('the question counts', () => discord.marks(thread) === '❓')
  const before = discord.in(thread).length
  await bot.stop()
  await launch()
  await new Promise(resolve => setTimeout(resolve, 4_000))
  expect(discord.in(thread)).toHaveLength(before)
  discord.click(mia, discord.in(thread).find(message => discord.text(message).includes('which colour'))!, 'red')
  await find(thread, /got "red"/)
}, 30_000)

it('answers a question once when two people click at the same time', async () => {
  const thread = await ask('pick a colour')
  const card = await find(thread, /which colour/)
  const copy = structuredClone(card)
  discord.click(mia, copy, 'red'); discord.click(ben, copy, 'blue')
  await find(thread, /got "/)
  await until('a note for the second one', () => discord.private.find(message => /already/.test(message.content ?? '')))
  expect(discord.in(thread).filter(message => /got "/.test(discord.text(message)))).toHaveLength(1)
})

it('hands over pdfs as they are and short text as words', async () => {
  const { id: thread } = discord.say(mia, channel, `<@${me}> hello`, { attachments: [attach('list.csv', 'a,b'), attach('all.zip', 'zip\0')] })
  expect(discord.text(await find(thread, /you said: <file[^]*hello/))).toContain('<file name="list.csv">\na,b\n</file>')
  await find(thread, 'i left out `all.zip`. i can only read pictures, pdfs and text up to 100 KB.')
  const report = { attachments: [attach('report.pdf', pdf(), 'application/pdf')] }
  const { length } = Buffer.from(pdf()).toString('base64')
  const got = (type: string, words: string) => until(`${type} with ${words}`, () => discord.in(thread).some(message => message.content === `got [["${type}","report.pdf",${length}],["text","${words}",null]]`))
  discord.say(mia, thread, 'and this', report)
  // The words come last, because they say who wrote them.
  await got('file', 'and this')
  discord.say(mia, thread, 'are you claude?')
  await find(thread, /you said: are you claude/)
  discord.say(mia, thread, 'then read it again', report)
  await got('document', 'then read it again')
  discord.say(mia, thread, 'and the list', { attachments: [attach('list.csv', 'a,b')] })
  await until('the list', () => discord.in(thread).some(message => message.content === 'got [["document","list.csv",3],["text","and the list",null]]'))
  discord.say(mia, thread, 'a locked one', { attachments: [attach('locked.pdf', pdf('/Encrypt 5 0 R'))] })
  await find(thread, "i left out `locked.pdf`. it's locked.")
  await find(thread, /you said: a locked one/)
  // A new thread starts with what the last one showed.
  await until('a check mark', () => discord.marks(thread) === '✅')
  const { id: other } = discord.say(mia, channel, `<@${me}> and here`, report)
  await find(other, /^got \[\["document"/)
}, 60_000)

it('takes no more pictures and pdfs once a thread is full of them', async () => {
  const big = (name: string) => attach(name, pdf('x'.repeat(7_000_000)), 'application/pdf')
  const { id: thread } = discord.say(mia, channel, `<@${me}> hello`, { attachments: [big('1.pdf'), big('2.pdf')] })
  await find(thread, /^got /)
  discord.say(mia, thread, 'and this', { attachments: [big('3.pdf'), big('4.pdf')] })
  await find(thread, '📎 i left out `4.pdf`. this thread is full. ask in a new one.')
}, 60_000)

it('leaves pdfs out when its model has no use for them', async () => {
  await bot.stop()
  bot = new DiscordBot((await readConfig(config('agent').replace('assistant: agent', 'assistant: agent, pdfs: false'), { TOKEN: 'x' }))[0]!, { rest: { api: discord.api } })
  await bot.start()
  const { id: thread } = discord.say(mia, channel, `<@${me}> hello`, { attachments: [attach('report.pdf', pdf(), 'application/pdf')] })
  await find(thread, "i left out `report.pdf`. my model can't read pdfs.")
  await find(thread, /you said: hello/)
})

it('posts files from its answers and from its tools, once', async () => {
  const thread = await ask('draw it')
  await until('the picture', () => discord.files(thread).length)
  expect(discord.files(thread)).toEqual([{ 'image.png': 'a picture' }])
  await find(thread, "i couldn't attach `big.pdf`. it's kept somewhere else: https://files.example/big.pdf")
  await bot.stop(); await launch('approver')
  const other = await ask('write a report')
  await find(other, 'results: saved 2 rows')
  await until('the report', () => discord.files(other).length)
  expect(discord.files(other)).toEqual([{ 'report.csv': 'a,b' }])
  await bot.stop(); await launch()
  await new Promise(resolve => setTimeout(resolve, 4_000))
  expect([discord.files(thread).length, discord.files(other).length]).toEqual([1, 1])
}, 40_000)

it('says so when the agent breaks', async () => {
  const thread = await ask('break')
  expect(discord.text(await find(thread, /i got stuck/))).toContain(`<@${mia.id}>`)
  await until('a warning', () => discord.marks(thread) === '⚠️')
})

it('approves what was approved while it was off, and passes on what was written after that', async () => {
  await bot.stop(); await launch('approver')
  const thread = await ask('refund this')
  await find(thread, /can i use refund/)
  await bot.stop()
  discord.say(mia, thread, 'approve')
  discord.say(mia, thread, 'and tell me when it is done')
  await launch('approver')
  await find(thread, /refunded 12/)
  await until('both are through', () => discord.in(thread).slice(1, 3).every(message => discord.marks(message.id) === ''))
  expect(discord.said(thread).join()).not.toMatch(/answer to the question above|can't tell/)
}, 40_000)

it('stops when someone says stop', async () => {
  const thread = await ask('hello there')
  await find(thread, /you said: hello/)
  discord.say(ben, thread, 'now go slowly')
  await until('it is working', () => discord.typing.has(thread))
  discord.say(ben, thread, 'Stop.')
  await find(thread, /^stopped\.$/)
  await until('it stopped', async () => { const threads = await fetch(`${url}/threads/search`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"status":"busy"}' }).then(response => response.json()) as unknown[]; return !threads.length })
  expect(discord.in(thread).filter(message => /you said: now/.test(message.content))).toHaveLength(0)
})

it('ignores people who are not on the list, and other bots', async () => {
  discord.say(stranger, channel, `<@${me}> do something`)
  await until('a polite no', () => discord.in(channel).find(message => message.content === 'ask mia to add you.'))
  discord.say({ ...stranger, id: '200000000000000008', bot: true }, channel, `<@${me}> do something`)
  discord.say(mia, channel, 'not for you')
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(discord.threads).toHaveLength(0)
  const thread = await ask('pick a colour')
  const card = await find(thread, /which colour/)
  discord.click(stranger, card, 'red')
  await until('a private no', () => discord.private.find(message => message.content === 'ask mia to add you.'))
  expect(discord.buttons(card).some(button => button.disabled)).toBe(false)
  discord.command(stranger, 'helper')
  await until('no list either', () => discord.private.filter(message => message.content === 'ask mia to add you.').length === 2)
  expect(discord.private.some(message => message.content?.includes(thread))).toBe(false)
})

it('opens a thread for work from elsewhere that asks for this bot, and leaves deleted ones alone', async () => {
  const post = (path: string, body: object) => fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(response => response.json() as Promise<{ thread_id: string }>)
  for (const metadata of [{ title: 'nightly check', kaskord: 'helper' }, { title: 'not ours' }]) {
    const { thread_id } = await post('/threads', { metadata })
    await post(`/threads/${thread_id}/runs`, { assistant_id: 'agent', input: { messages: [{ role: 'user', content: 'pick a colour' }] } })
  }
  const thread = (await until('a thread', () => discord.threads[0])).id as string
  await find(thread, /which colour/)
  expect(discord.threads.map(other => other.name)).toEqual(['nightly check'])
  discord.drop(thread)
  await new Promise(resolve => setTimeout(resolve, 7_000))
  expect(discord.threads).toHaveLength(0)
}, 30_000)

describe('something the bot posted by itself', () => {
  const call = (path: string, body: object) => fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(response => response.json() as Promise<any>)
  const link = (post: { id: string }) => `https://discord.com/channels/${guild}/${channel}/${post.id}`
  /** A post whose conversation was saved with it, the way a nightly run does. */
  const recorded = async (words: string, more = {}) => {
    const post = discord.own(words)
    const { thread_id } = await call('/threads', { metadata: { kaskord: 'helper', discord: link(post), graph_id: 'agent', ...more } })
    await call(`/threads/${thread_id}/state`, { values: { messages: [{ type: 'human', content: 'the nightly run', id: 'h' }, { type: 'ai', content: words, id: 'a' }] } })
    return { post, id: thread_id as string }
  }
  const history = async (id: string) => (await fetch(`${url}/threads/${id}`).then(response => response.json() as Promise<any>)).values.messages.map((message: any) => String(message.content).split('\n')[0])

  it('goes on from a copy of the conversation that wrote it, in a thread under the reply', async () => {
    const { post, id } = await recorded('tonight sales went up')
    discord.say(mia, discord.branch(mia, post), 'and yesterday?')
    await find(post.id, /you said: and yesterday\?/)
    const reply = discord.answer(ben, post, 'why is that?')
    const other = discord.answer(mia, post, 'fix the texts')
    await find(reply.id, /you said: why is that\?/)
    await find(other.id, /you said: fix the texts/)
    // The words are not repeated, and nobody hears about the other conversations.
    for (const { id } of [reply, other]) expect(discord.said(id)).toHaveLength(1)
    await until('a check mark', () => discord.marks(reply.id) === '✅')
    discord.say(mia, reply.id, 'and tomorrow?')
    await find(reply.id, /you said: and tomorrow\?/)
    const [copy] = await call('/threads/search', { metadata: { kaskord: 'helper', discord: link(reply) } })
    expect(copy.metadata).toMatchObject({ title: 'why is that?', graph_id: 'agent' })
    expect(await history(copy.thread_id)).toEqual(['the nightly run', 'tonight sales went up', 'why is that?', 'you said: why is that?', 'and tomorrow?', 'you said: and tomorrow?'])
    expect(await history(id)).toEqual(['the nightly run', 'tonight sales went up', 'and yesterday?', 'you said: and yesterday?'])
  })

  it('goes on after a restart without repeating anything', async () => {
    const { post, id } = await recorded('tonight sales went up')
    const reply = discord.answer(ben, post, 'why is that?')
    await find(reply.id, /you said: why is that\?/)
    // This one only has a question so far, and nothing in its thread shows what it goes on from.
    const asking = discord.answer(ben, post, 'pick a colour')
    await find(asking.id, /which colour/)
    // And this one has no thread yet.
    const slow = discord.answer(ben, post, 'slowly now')
    await until('the run', async () => (await call('/threads/search', { metadata: { discord: link(slow) }, status: 'busy' })).length)
    await bot.stop(); await launch()
    discord.say(ben, reply.id, 'still there?')
    await find(reply.id, /you said: still there\?/)
    discord.say(ben, asking.id, 'red')
    await find(asking.id, /got "red"/)
    for (const { id } of [reply, asking, slow]) expect(discord.said(id).filter(text => text.includes('tonight sales'))).toEqual([])
    expect(discord.said(reply.id)).toHaveLength(2)
    expect(discord.threads.some(thread => thread.id === slow.id)).toBe(false)
    expect(await history(id)).toHaveLength(2)
  })

  it('answers in a thread that a person opened under it, without a tag', async () => {
    const { post, id } = await recorded('tonight sales went up')
    discord.say(mia, discord.branch(mia, post), 'tell me more')
    await find(post.id, /you said: tell me more/)
    expect(await history(id)).toEqual(['the nightly run', 'tonight sales went up', 'tell me more', 'you said: tell me more'])
    // A thread under someone else's message is none of its business.
    const other = discord.say(mia, channel, 'lunch?')
    discord.say(ben, discord.branch(mia, other), 'yes')
    await new Promise(resolve => setTimeout(resolve, 2_500))
    expect(discord.said(other.id)).toHaveLength(0)
  })

  it('shows the agent the whole post when no conversation was saved', async () => {
    const words = `sales went up. ${'a long story. '.repeat(100)}the end`
    const post = discord.own(words)
    const reply = discord.answer(ben, post, 'why?')
    await find(reply.id, /you said: why\?/)
    expect(discord.said(reply.id).join('\n')).toContain('this is about what you posted in the channel:')
    expect(discord.said(reply.id).join('\n')).toContain('the end')
  })

  it('takes a thumb for the run that wrote it, before and after someone replies', async () => {
    const run = '01a2bbbb-0000-7000-8000-000000000000'
    const { calls, close } = await thumbs()
    const { post, id } = await recorded('tonight sales went up', { run })
    // As long as discord allows, which is more than kaskord puts in one message.
    const { post: long } = await recorded('sales went up. '.repeat(131), { run })
    const { post: unknown } = await recorded('written by hand')
    discord.emote(stranger, post, '👍')
    discord.emote(ben, discord.own('no conversation behind this'), '👍')
    discord.emote(ben, post, '👍')
    const good = await until('the thumb', () => calls[0])
    expect(good.body).toMatchObject({ run_id: run, score: 1, feedback_source: { metadata: { from: 'ben' } } })
    discord.emote(ben, long, '👎')
    expect((await until('the thumb on the long one', () => calls[1])).body).toMatchObject({ run_id: run, score: 0 })
    // A thumb is not a conversation.
    expect(discord.threads.filter(thread => [post.id, long.id].includes(thread.id))).toHaveLength(0)

    const reply = discord.answer(ben, post, 'why is that?')
    const asked = discord.answer(ben, unknown, 'why is that?')
    const answer = await find(reply.id, /you said: why is that\?/)
    await find(asked.id, /you said: why is that\?/)
    // The run that answered has the post in its state, but didn't write it.
    discord.emote(mia, unknown, '👎')
    await until('the refusal', () => vi.mocked(console.error).mock.calls.some(([line]) => String(line).includes('nothing says which run wrote')))
    discord.emote(mia, post, '👎')
    expect((await until('the later thumb', () => calls[2])).body).toMatchObject({ run_id: run, score: 0, feedback_source: { metadata: { from: 'mia' } } })
    discord.emote(mia, answer, '👍')
    const [copy] = await call('/threads/search', { metadata: { discord: link(reply) } })
    const [replied] = await fetch(`${url}/threads/${copy.thread_id}/runs`).then(response => response.json()) as { run_id: string }[]
    expect((await until('the thumb on the reply', () => calls[3])).body).toMatchObject({ run_id: replied!.run_id, score: 1 })
    discord.emote(ben, post, '👍', true)
    expect(await until('it is gone', () => calls[4])).toMatchObject({ method: 'DELETE', path: `/api/v1/feedback/${good.body.id}` })
    close()
  })

  it('is background for a request without a reply, also when it is older', async () => {
    discord.own('sales went up')
    const thread = await ask('what do you make of it?')
    expect(discord.text(await find(thread, /you said: what do you make of it/))).toContain('you: sales went up')
  })
})

it('lists what is waiting for someone', async () => {
  const thread = await ask('pick a colour')
  await until('waiting', () => discord.marks(thread) === '❓')
  discord.command(ben, 'helper')
  await until('the list', () => discord.private.find(message => message.content?.includes('**waiting for you**') && message.content.includes(thread)))
  expect(discord.commands.map(command => command.name)).toEqual(['helper'])
})

/** A stand-in for langsmith's feedback, and the bot started again with it. */
async function thumbs() {
  const calls: { method: string; path: string; body: any }[] = []
  const store = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.headers['x-api-key'] === 'feedback-key') calls.push({ method: req.method!, path: req.url!, body: raw && JSON.parse(raw) })
    res.writeHead(200).end('{}')
  })
  await new Promise<void>(resolve => store.listen(0, '127.0.0.1', resolve))
  const relaunch = async () => {
    await bot.stop()
    const source = config('agent').replace('assistant: agent', `assistant: agent, feedback: { key: feedback-key, project: ${project}, url: "http://127.0.0.1:${(store.address() as AddressInfo).port}" }`)
    bot = new DiscordBot((await readConfig(source, { TOKEN: 'x' }))[0]!, { rest: { api: discord.api } })
    await bot.start()
  }
  await relaunch()
  return { calls, relaunch, close: () => { store.closeAllConnections(); store.close() } }
}

it('saves a thumb on an answer in langsmith, for the run that wrote it, and takes it back', async () => {
  const { calls, relaunch, close } = await thumbs()
  const thread = await ask('hello there')
  const first = await find(thread, /you said: hello there/)
  discord.say(ben, thread, 'and me')
  const second = await find(thread, /you said: and me/)
  // The answer was given before this start, so discord.js has never seen it.
  await relaunch()
  discord.emote(stranger, second, '👎')
  discord.emote(ben, second, '🎉')
  discord.emote(ben, first, '👍🏽')
  const good = await until('the thumb', () => calls[0])
  const [found] = await fetch(`${url}/threads/search`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: { discord: `https://discord.com/channels/${guild}/${channel}/${thread}` } }) }).then(response => response.json()) as any[]
  const runs = (await fetch(`${url}/threads/${found.thread_id}/runs`).then(response => response.json()) as any[]).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
  expect(runs).toHaveLength(2)
  expect(good).toMatchObject({ method: 'POST', path: '/api/v1/feedback', body: { run_id: runs[0].run_id, session_id: project, key: 'thumbs', score: 1, feedback_source: { metadata: { kaskord: 'helper', from: 'ben' } } } })
  discord.emote(mia, second, '👎')
  const bad = await until('the other thumb', () => calls[1])
  expect(bad.body).toMatchObject({ run_id: runs[1].run_id, score: 0 })
  discord.emote(ben, first, '👍🏽', true)
  expect(await until('it is gone', () => calls[2])).toMatchObject({ method: 'DELETE', path: `/api/v1/feedback/${good.body.id}` })
  expect(good.body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)
  close()
})
