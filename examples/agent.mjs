// a whole agent for kaskord in one file, to try and to copy. it repeats what you say, and "paint" makes it ask for a colour.
// yours would do the same with an api: kaskord only wants to know what happened.
//
//   agent:
//     custom:
//       file: ./agent.mjs
//       colours: [red, blue]
import { randomUUID } from 'node:crypto'

/** @type {import('kaskord').MakeAgent} */
export default settings => {
  const jobs = new Map()
  const say = (job, text) => job.messages.push({ id: randomUUID(), text, thoughts: [] })
  const hear = (job, message) => {
    if (/paint/i.test(message.text)) job.asks = [{ id: randomUUID(), questions: [{ text: 'which colour?', options: settings.colours }], links: [] }]
    else say(job, `${message.from.name} said: ${message.text}`)
  }
  return {
    every: 1_000,   // how often kaskord calls read, in milliseconds
    settle: 500,    // how long it collects messages, so three quick ones arrive as one

    // someone tagged the bot. return an id of up to 40 characters
    async start(message) {
      const id = randomUUID()
      const job = { url: message.url, title: message.text.slice(0, 100), messages: [], asks: [] }
      jobs.set(id, job)
      hear(job, message)
      return id
    },
    // someone wrote more in the thread
    async send(id, message) { hear(jobs.get(id), message) },
    // someone answered. picks are positions in the options, text is what they typed instead
    async answer(id, ask, { replies: [reply] }) {
      const job = jobs.get(id)
      job.asks = []
      say(job, `painted it ${reply.text ?? ask.questions[0].options[reply.picks[0]]}.`)
    },
    // someone wrote "stop"
    async stop(id) { jobs.get(id).asks = [] },
    // everything there is to show. status is working, waiting, done or stuck
    async read(id) {
      const { title, messages, asks } = jobs.get(id)
      return { title, status: asks.length ? 'waiting' : 'done', messages, thinking: [], asks }
    },
    // after a restart: the id for a discord message, or undefined
    async find(url) { return [...jobs].find(([, job]) => job.url === url)?.[0] },
    // ids of work that needs a person. work that didn't start in discord gets its thread this way
    async waiting() { return [...jobs].filter(([, job]) => job.asks.length).map(([id]) => id) },
  }
}
