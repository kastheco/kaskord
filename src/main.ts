#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { DiscordBot } from './bot.ts'
import { readConfig } from './config.ts'
import { init } from './init.ts'

async function setUp() {
  if (!process.stdin.isTTY) throw new Error('init asks a few questions, so it needs a terminal.')
  let hidden = false
  const lines = createInterface({ input: process.stdin, terminal: true, output: new Writable({ write(chunk, _, done) { if (!hidden) process.stdout.write(chunk); done() } }) })
  lines.once('SIGINT', () => { console.log(); process.exit(130) })
  try {
    await init({ say: text => console.log(text), async ask(text, secret = false) {
      if (!secret) return lines.question(text)
      process.stdout.write(text)
      hidden = true
      try { return await lines.question('') } finally { hidden = false; console.log() }
    } })
  } finally { lines.close() }
}

const setup = process.argv[2] === 'init'
const path = setup ? 'kaskord.yaml' : process.argv[2] ?? 'kaskord.yaml'
try {
  if (setup) await setUp()
  // What is already set wins over the file.
  if (existsSync('.env')) process.loadEnvFile()
  const bots = (await readConfig(await readFile(path, 'utf8'), process.env, dirname(path))).map(bot => new DiscordBot(bot))
  const stop = () => void Promise.allSettled(bots.map(bot => bot.stop())).then(() => process.exit(0))
  process.once('SIGINT', stop).once('SIGTERM', stop)
  // A bot that can't start must not take the others down with it.
  const started = await Promise.allSettled(bots.map(bot => bot.start()))
  for (const result of started) if (result.status === 'rejected') console.error(result.reason instanceof Error ? result.reason.message : result.reason)
  if (started.every(result => result.status === 'rejected')) process.exit(1)
} catch (error) {
  console.error(error instanceof Error && 'code' in error && error.code === 'ENOENT' ? `there is no ${path}. to make one: npx kaskord init` : error instanceof Error ? error.message : error)
  process.exit(1)
}
