#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DiscordBot } from './bot.ts'
import { readConfig } from './config.ts'

const path = process.argv[2] ?? 'kaskord.yaml'
try {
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
  console.error(error instanceof Error && 'code' in error && error.code === 'ENOENT' ? `there is no ${path}. how to write one: https://github.com/kastheco/kaskord#-start` : error instanceof Error ? error.message : error)
  process.exit(1)
}
