import { AIMessage, type BaseMessage } from '@langchain/core/messages'
import { fakeModel } from '@langchain/core/testing'
import { interrupt, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph'
import { createAgent, humanInTheLoopMiddleware, tool } from 'langchain'
import { z } from 'zod'

/** Agents without a real model. What they do depends on the words they get. */
export const agent = new StateGraph(MessagesAnnotation)
  .addNode('think', async state => {
    const said = String(state.messages.at(-1)?.content)
    type Block = { type: string; data?: string; source?: { data: string }; title?: string; metadata?: { title: string }; text?: string }
    if (Array.isArray(state.messages.at(-1)?.content)) return { messages: [new AIMessage(`got ${JSON.stringify((state.messages.at(-1)!.content as Block[]).map(({ type, data, source, title, metadata, text }) => [type, title ?? metadata?.title ?? text?.split('\n')[0], (data ?? source?.data)?.length]))}`)] }
    if (said.includes('claude')) return { messages: [new AIMessage({ content: `you said: ${said}`, response_metadata: { model_provider: 'anthropic' } })] }
    if (said.includes('draw')) return { messages: [new AIMessage({ content: [{ type: 'image', mimeType: 'image/png', data: Buffer.from('a picture').toString('base64') }, { type: 'file', url: 'https://files.example/big.pdf', mimeType: 'application/pdf', metadata: { filename: 'big.pdf' } }] })] }
    if (said.includes('break')) throw new Error('broken on purpose')
    if (said.includes('slowly')) await new Promise(resolve => setTimeout(resolve, 30_000))
    return { messages: [new AIMessage(said.includes('colour') ? 'let me check that.' : `you said: ${said}`)] }
  })
  .addNode('ask', state => String(state.messages.at(-2)?.content).includes('colour')
    ? { messages: [new AIMessage(`got ${JSON.stringify(interrupt({ question: 'which colour?', options: ['red', 'blue'] }))}`)] } : {})
  .addEdge(START, 'think').addEdge('think', 'ask').compile()

/** LangChain's own approval middleware, around tools that need a person. */
const words = (message: BaseMessage | undefined) => String(message?.content)
const model = fakeModel()
for (let turn = 0; turn < 200; turn++) model.respond(messages => {
  const last = messages.at(-1)
  if (last?.getType() === 'tool') return new AIMessage(`results: ${messages.slice(messages.findLastIndex(message => message.getType() === 'ai') + 1).map(words).join(' | ')}`)
  const id = () => crypto.randomUUID()
  if (/order/.test(words(last))) return new AIMessage({ content: 'let me look that up.', tool_calls: [{ name: 'search_orders', args: { who: 'ana' }, id: id() }] })
  if (/report/.test(words(last))) return new AIMessage({ content: '', tool_calls: [{ name: 'make_report', args: { rows: 2 }, id: id() }] })
  const calls = [...(/refund/.test(words(last)) ? [{ name: 'refund', args: { amount: 12 }, id: id() }] : []), ...(/email/.test(words(last)) ? [{ name: 'email', args: { to: 'ana' }, id: id() }] : [])]
  return new AIMessage({ content: '', tool_calls: calls })
})
export const approver = createAgent({
  model,
  tools: [
    tool(({ who }: { who: string }) => `one order for ${who}`, { name: 'search_orders', description: 'search', schema: z.object({ who: z.string() }) }),
    tool(({ amount }: { amount: number }) => `refunded ${amount}`, { name: 'refund', description: 'refund', schema: z.object({ amount: z.number() }) }),
    tool(({ rows }: { rows: number }) => [`saved ${rows} rows`, { type: 'file', data: Buffer.from('a,b').toString('base64'), mimeType: 'text/csv', metadata: { filename: 'report.csv' } }], { name: 'make_report', description: 'report', schema: z.object({ rows: z.number() }), responseFormat: 'content_and_artifact' }),
    tool(({ to }: { to: string }) => `emailed ${to}`, { name: 'email', description: 'email', schema: z.object({ to: z.string() }) }),
  ],
  middleware: [humanInTheLoopMiddleware({ interruptOn: { refund: { allowedDecisions: ['approve', 'reject'] }, email: { allowedDecisions: ['approve', 'respond'] } } })],
}).graph
