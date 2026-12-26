<p align="center">
  <img src="docs/assets/banner.webp" alt="kaskord. five glowing paper lanterns, each with its own face, hang from one red cord over a night sea." width="100%">
</p>

<h3 align="center">a discord front end for your hosted agents and software factories, such as langsmith agents and warp.dev</h3>

<p align="center">
  <a href="https://www.npmjs.com/package/kaskord"><img src="https://img.shields.io/npm/v/kaskord?style=flat-square&amp;labelColor=131737&amp;color=d63e28&amp;logo=npm" alt="npm version"></a>
  <a href="https://github.com/kastheco/kaskord/releases/latest"><img src="https://img.shields.io/github/v/release/kastheco/kaskord?style=flat-square&amp;labelColor=131737&amp;color=d63e28&amp;logo=github" alt="latest release"></a>
  <a href="https://github.com/kastheco/kaskord/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/kastheco/kaskord/ci.yml?branch=main&amp;label=build&amp;style=flat-square&amp;labelColor=131737&amp;logo=githubactions&amp;logoColor=white" alt="build status"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/kaskord?style=flat-square&amp;labelColor=131737&amp;color=7c5fb0&amp;logo=nodedotjs" alt="node version"></a>
  <a href="docs/guide.md#connect-something-else"><img src="https://img.shields.io/npm/types/kaskord?style=flat-square&amp;labelColor=131737&amp;color=7c5fb0&amp;logo=typescript" alt="types included"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/kastheco/kaskord?style=flat-square&amp;labelColor=131737&amp;color=7c5fb0" alt="license"></a>
</p>

<p align="center">
  <a href="#-start">start</a> ·
  <a href="#-langsmith">langsmith</a> ·
  <a href="#-warp">warp</a> ·
  <a href="#-claude-untested">claude (untested)</a> ·
  <a href="#-your-own-agent">your own agent</a> ·
  <a href="docs/guide.md">guide</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/demo-still.webp">
    <img src="docs/assets/demo.webp" alt="ana tags @helper to refund a broken order. helper opens a thread, says what it found and asks to refund $42. carl clicks approve and it's done. ana asks a follow-up without a tag, and helper answers." width="100%">
  </picture>
</p>

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="docs/assets/faces.webp" alt="three lanterns side by side: a sly fox, a grinning one and a one-eyed one" width="100%"><br>
      <strong>every agent is somebody</strong><br>
      its own name, face and channels. one cord holds them all.
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/assets/asks.webp" alt="the fox lantern above a green check button and a red cross button, with a finger pressing the green one" width="100%"><br>
      <strong>it asks, you click</strong><br>
      questions and approvals arrive as buttons, right in the thread.
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/assets/quiet.webp" alt="the sleepy lantern, its thoughts tucked behind a folding fan" width="100%"><br>
      <strong>answers up front</strong><br>
      the thinking folds away behind one button, and never pings.
    </td>
  </tr>
</table>

- **tag it once.** it opens a thread, and nobody in there has to tag it again.
- **"fix that" is enough.** it reads the last few messages before yours, so it knows what "that" is.
- **files go both ways.** attach a [pdf, a picture or a log](docs/guide.md#files), and what the agent makes lands in the thread.
- **names become links.** [show it](docs/guide.md#turn-names-into-links) how you name tickets and PRs, and every `APP-42` it mentions opens the right one.
- **one small program.** no database, no public address. restart it, and it finds its threads, catches up on what people wrote meanwhile, and carries on.

<p align="center"><img src="docs/assets/cord.svg" alt="" width="100%"></p>

## <img src="docs/assets/fox.webp" alt="" width="34" align="top"> start

you need [node](https://nodejs.org) 22 or newer and a discord server where you can add bots.

```bash
npx kaskord init
```

it asks for a [discord bot token](https://discord.com/developers/applications), a channel and your agent, writes `kaskord.yaml`, and starts. no agent yet? it has a small one to play with.

the file is short, so you can also write it yourself:

```yaml
bots:
  helper:
    token: ${DISCORD_TOKEN}
    channels: ["123456789012345678"]    # where people can tag it
    people:                             # who it listens to
      ana: "234567890123456789"
    roles:                              # and everyone with this role
      crew: "345678901234567890"
    owner: ana                          # who it pings when it has a question
    agent:
      langsmith:
        url: https://your-agent.example.langgraph.app
        api_key: ${LANGSMITH_API_KEY}
```

the two secrets go in `.env` next to it. from then on, it's `npx kaskord`.

<p align="center"><img src="docs/assets/cord.svg" alt="" width="100%"></p>

## <img src="docs/assets/sleepy.webp" alt="" width="34" align="top"> langsmith

works with managed agents, langsmith deployments and any agent server you host. the approvals your agent already asks for become buttons, without a change to its code. [more](docs/guide.md#langsmith)

## <img src="docs/assets/grin.webp" alt="" width="34" align="top"> warp

tag your factory with a bug or an idea, and the thread follows it to the pull request. when the factory needs a decision, it asks there. swap the `agent` part for this. [more](docs/guide.md#warp)

```yaml
    agent:
      warp:
        factory: your-factory-id
        key: ${WARP_FACTORY_KEY}
        owner_key: ${WARP_OWNER_KEY}
```

## <img src="docs/assets/grump.webp" alt="" width="34" align="top"> claude (untested)

each thread is a session of your claude managed agent, and its permission requests become buttons. it's new and hasn't met a real key yet. [try it with yours](docs/guide.md#try-it-with-your-key)

```yaml
    agent:
      claude:
        agent: agent_...
        environment: env_...
        key: ${ANTHROPIC_API_KEY}
```

## <img src="docs/assets/eye.webp" alt="" width="34" align="top"> your own agent

one file with seven functions, and it hangs on the same cord. [here's how](docs/guide.md#connect-something-else)

```yaml
    agent:
      custom:
        file: ./my-agent.mjs
```

<br>

<p align="center">
  <sub>presented by <a href="https://kasthe.co">kas</a> · <a href="LICENSE">mit</a></sub>
</p>
