# the guide

everything the [front page](../README.md) leaves out.

**set it up:** [run it](#run-it) · [the config](#the-config) · [who can do what](#who-can-do-what) · [names into links](#turn-names-into-links)<br>
**use it:** [ask](#ask) · [files](#files) · [answer](#answer) · [stop](#stop) · [what pings](#what-pings) · [what it looks like](#what-it-looks-like)<br>
**connect it:** [langsmith](#langsmith) · [warp](#warp) · [claude (untested)](#claude-untested) · [something else](#connect-something-else)<br>
**good to know:** [limits](#limits) · [when it won't start](#when-it-wont-start) · [work on it](#work-on-it)

<p align="center"><img src="assets/cord.svg" alt="" width="100%"></p>

## run it

`npx kaskord init` sets up a new bot in the folder you're in. it checks the token with discord, turns on **message content intent**, waits while you invite the bot, and writes `kaskord.yaml` and `.env`. it never changes a `kaskord.yaml` that's already there.

after that, it's one command:

```bash
npx kaskord
```

it reads `kaskord.yaml` and `.env` in the folder you're in. put another file's name at the end to use that config. what's already set in the environment wins over `.env`.

or with docker, from a clone of this repo:

```bash
docker build -t kaskord .
docker run --env-file .env -v ./kaskord.yaml:/app/kaskord.yaml kaskord
```

it only makes outgoing connections, so it runs anywhere a small process can stay up. run one copy. two would both answer, except [during an update](#restarts-and-updates).

### restarts and updates

it saves nothing. after a restart it finds its threads in discord, asks the agent what happened and posts what's missing. old buttons keep working.

what people wrote while it was off goes to the agent then, in order, as if it had just been written. some of it has to be written again:

- anything from before its very first start.
- anything older than an hour. by then, people have usually moved on or asked somewhere else. where [a model decides](#when-people-talk-to-each-other), a message without a tag counts for ten minutes.
- a message it may have passed on before it stopped. when in doubt, it leaves it alone.
- an answer in your own words. only the exact text of an option counts, so "is it down?" never turns into a no.
- a "stop", when the agent has said something new since.

for the last two, it tells you.

it goes by its reactions, so it needs the permission to add them.

files made shortly before a restart may not be posted anymore. the thread then names them, because nothing shows for sure whether people got them, and nobody gets a file twice.

in an update, the old copy and the new one can overlap for up to three minutes. in that time the new one waits 8 to 16 seconds before it takes a message, also a "stop", to see if the old one has it. leave a minute between two updates, and keep the machine's clock right.

## the config

all your bots live in one file. [the example](../kaskord.example.yaml) has one for langsmith and one for warp.

| | |
| --- | --- |
| the bot's name | also its command, like `/helper`. lowercase letters, digits, `_` and `-` |
| `token` | from its discord app. every bot needs an app of its own |
| `channels` | where people can tag it, with [rules per channel](#rules-for-a-channel) if you like. [work from elsewhere](#work-that-starts-elsewhere) lands in the first one |
| `people` | who can use it: a name you pick, and their discord id |
| `roles` | everyone with one of these discord roles can use it, too: a name you pick, and the role's id. optional |
| `owner` | one of those people. gets pinged for every question |
| `links` | [names that turn into links](#turn-names-into-links). optional |
| `agent` | [`langsmith`](#langsmith), [`warp`](#warp), [`claude`](#claude-untested) (untested) or [`custom`](#connect-something-else) |

next to `bots`, [`decide`](#when-people-talk-to-each-other) says which model decides about messages without a tag. optional.

### rules for a channel

a channel is its id, or its id with rules. this one lets people call `builder` into the channel where they talk with another bot:

```yaml
channels:
  - "123456789012345678"            # where it works
  - id: "234567890123456789"        # where it can be called in
    inside_threads: true
    hear_bots: true
    open_in: "123456789012345678"
    people: [ana, ben]
```

| | | without it |
| --- | --- | --- |
| `inside_threads` | a tag works in threads the bot didn't open. the agent gets what was said there, up to the last 100 messages | it asks people to tag it in the channel |
| `hear_bots` | the agent also reads what other bots said there | it only reads people and itself |
| `open_in` | the threads for what's asked here open in that channel, and it leaves a link. it has to be one of the bot's own channels | they open here |
| `people` | who can use it here, by the names in `people` and `roles` | all of them |
| `decide` | its threads here are [sorted by a model](#when-people-talk-to-each-other) first | everything people write there wakes it |
| `untagged` | what it [takes without a tag](#without-a-tag) here, in a few words | it needs a tag |

threads can't hold threads. so when it's called into one, the bot opens its own in the channel, or in `open_in`, and pings whoever asked when there's an answer. with `open_in`, only a tag in the text counts, so replying to its link starts nothing.

- **secrets stay out of the file.** `${NAME}` is read from the environment.
- **discord ids go in quotes.** without them, yaml rounds them to a different number.

## who can do what

| | people and roles in the config | everyone else in the channel |
| --- | --- | --- |
| start, add, answer, stop | yes | no |
| see the thinking, use the command | yes | no |
| read the threads | yes | yes |

a role is checked every time, so whoever loses it is out right away. to let in the whole server, use the server's own id as a role.

the agent knows people from `people` by the name you gave them, and everyone else by their discord username. display names don't count, because anyone can change theirs to yours.

a thread is as private as its channel. use a private channel for private work.

when someone tags the bot, the agent also reads [the last few messages](#ask) in that channel, whoever wrote them. in a channel that's open to strangers, give the agent only tools you'd trust it with there, and put approvals on the rest.

messages from other bots never start anything. the agent only reads them where [`hear_bots`](#rules-for-a-channel) is on. in its own threads, a bot leaves a message alone when it tags another bot and not this one.

## turn names into links

say what your tickets and PRs look like, and they become links wherever the agent mentions one.

```yaml
links:
  'APP-\d+': https://linear.app/acme/issue/$&
  '(web|api)#(\d+)': https://github.com/acme/$1/pull/$2
```

on the left is a regular expression. on the right, `$&` is the whole name, and `$1` and `$2` are its groups. text in code blocks stays as it is.

<p align="center"><img src="assets/cord.svg" alt="" width="100%"></p>

## ask

tag the bot in one of its channels, with what you need in the same message. it reacts with 👀, and opens a thread as soon as it has something to say. in the thread, write without a tag.

a message that only tags someone else, or is only emoji, is for people. the bot leaves it alone, and an open question stays open.

to add something before the thread is there, reply to your own request and tag the bot again.

the reaction on your request shows where it stands:

| | |
| --- | --- |
| 👀 | working on it |
| ❓ | needs a person |
| ✅ | done |
| ⚠️ | stuck |

`/<bot name>` lists everything that's waiting, stuck or running.

along with your words, the agent gets your name, [what you attached](#files), the message you replied to, and up to ten messages people wrote in the channel in the hour before.

### when people talk to each other

a small decision model can sort what's written in a thread, so "are we still on for lunch?" doesn't wake the agent or answer its question. name the model once, and turn it on per channel:

```yaml
decide:
  model: typesafe/jev-1.16
  key: ${OPENROUTER_API_KEY}
bots:
  builder:
    channels:
      - id: "123456789012345678"
        decide: true
```

a tag, a reply to the bot, anything attached, "stop" and the exact text of an option always go through. so does everything when the model is down. what it left out comes along as background with the next message that does go through. an answer to an open question goes alone.

it also sorts [replies to the same post](#what-your-agent-posts-by-itself). about the same thing, they end up in one conversation.

### without a tag

the same model can hand out what's written in a channel. say what each bot takes there:

```yaml
bots:
  builder:
    channels:
      - id: "123456789012345678"
        untagged: changes our apps and sites. fixes, new features, releases
  ideas:
    channels:
      - id: "123456789012345678"
        untagged: how ads and offers are doing, and what to try next
```

one bot gets the message, or nobody does. that bot starts as if it was tagged, and its agent is told that nobody did. when the model isn't sure or is down, nobody gets it. a second message from the same person within five minutes joins the first, as long as the bot hasn't said anything yet.

a message that tags anyone, or replies to a bot, never goes to the model. neither does one from someone who can't use the bots there. in threads a bot didn't open, it still needs a tag.

### tune it

```yaml
decide:
  threads:
    dry_run: true
  channels:
    sure: 0.8
```

| | in `threads` | in `channels` | without it |
| --- | --- | --- | --- |
| `dry_run` | everything goes through | nobody gets anything | off |
| `sure` | how sure it has to be that a message isn't for the bot | how sure it has to be about the bot it picks | 0.7 |

a dry run logs what it would do, with a link to each message. start with one, and read the log after a day.

`url`, next to `model`, is for another address that takes the same requests as openrouter. and in `threads` you can sort messages into kinds of your own:

```yaml
  threads:
    ask: What is `new_message`?
    send:
      work: Asks for something, or says something about the work.
    ignore:
      chat: People talking to each other.
```

in the descriptions you can name what the model sees: `bot`, `open_question`, `earlier` and `new_message`.

for each message, the model's provider gets the text, the name of who wrote it, and up to eight messages from before it with their names. in a thread it also gets the open question. in a channel it gets the channel's name, and nothing older than an hour. channels with neither setting send nothing.

## files

attach up to five at a time, pictures included. each can be up to 7.5 MB, and all of them together 18 MB. the agent only gets what's attached to the messages it gets, not the files in the background it reads.

| you attach | langsmith | claude | warp |
| --- | --- | --- | --- |
| png, jpeg, gif, webp | yes | yes | with the first message |
| a pdf | [if its model reads them](#files-with-langsmith) | yes | no |
| text up to 100 KB, such as csv, md, json or a log | yes | yes | yes |
| anything else | no | in its sandbox | no |

a pdf that's locked, damaged or longer than 600 pages is left out, because the agent would fail on it, and on everything you write after it.

claude models behind langsmith get a text file as a document of its own. every other agent gets it in the message, in front of the words, as `<file name="…">`, the text, and `</file>`. if your agent checks what people typed, for example before it writes to an address, it has to skip those parts.

a file the agent makes comes right after its answer, and the answer never waits for it. an answer gets its ten newest files, and a line that says how many more there are. how the agent hands them over: [langsmith](#files-with-langsmith), [warp](#warp), [claude](#claude-untested), [your own](#connect-something-else).

when a thread opens for [work from elsewhere](#work-that-starts-elsewhere), the files from before that stay where they are.

when a file can't be passed on, in either direction, the thread says which one and why. the rest still goes through.

names lose everything but letters, digits, spaces and `. _ - ( )`.

a bot you invited before it could send files may need the permission **attach files**.

## answer

| the agent asks | you get |
| --- | --- |
| one question with up to four short options | buttons |
| one with more options, longer ones, or several to pick | a menu |
| one without options | a button that opens a text field |
| two to five questions | a form |

the option the agent suggests comes first. **something else** lets you answer in your own words.

you can also type. when one question is open, what you write in the thread is the answer to it, and typing an option's name picks it.

the first answer counts. the buttons switch off, and a small line says who answered what.

## stop

write "stop" in the thread. if there's no thread yet, reply to your request with a tag and "stop".

while a question is open, "stop" counts as its answer. answer first, then stop.

## what pings

| | who |
| --- | --- |
| a question | whoever asked for the work, and the owner |
| it got stuck | whoever asked for the work |
| the end of work that took over a minute | whoever asked for the work |
| the agent writes `@ana` | ana, if she's in `people` or has used the bot since it started |

everything else arrives silently or without a ping.

## what it looks like

**thinking.** while the agent works, one small grey message says what it's doing and keeps editing itself. with the answer it shrinks to "💭 thought for 1m 9s". **show** opens the steps, for the person who clicked only.

**answers.** models write markdown that discord can't show, so kaskord translates it:

| the agent writes | discord shows |
| --- | --- |
| a small table | neat columns |
| a wide table, or one with links | a list |
| a checkbox | ☐ or ☑ |
| `2026-01-31T09:00:00Z` | that moment in each reader's own time zone |
| a picture | a link to it |
| something that looks like an api key | `[hidden]` |

long answers are split between paragraphs, and code blocks survive the cut.

<p align="center"><img src="assets/cord.svg" alt="" width="100%"></p>

## langsmith

works with managed agents, langsmith deployments, and any [agent server](https://docs.langchain.com/langsmith/agent-server) you run.

```yaml
agent:
  langsmith:
    url: https://your-agent.example.langgraph.app
    assistant: agent                  # the graph or assistant. this is the default
    api_key: ${LANGSMITH_API_KEY}
```

a server of your own without a login needs neither `api_key` nor `secret`.

### managed agents

if the agent uses `auth: "backend"`, give kaskord the agent's secret in place of `api_key`:

```yaml
    secret: ${MDA_INGRESS_SECRET}
```

to the agent, everyone in discord is then one user, `kaskord:<bot name>`. managed agents hide a thread from every other user, and here the whole team shares it. each message still says who wrote it.

### approvals

`interruptOn` and the human-in-the-loop middleware work as they are, from javascript and python.

- you get **approve** and **reject**, or whichever of the two the agent allows.
- typing something instead rejects, with your words as the reason. if the agent takes `respond` but not `reject`, your words become the tool's result.
- by default it asks "can i use refund?" and lists the arguments. set a `description` on the tool in `interruptOn` to word it yourself.

### thumbs

react to an answer with 👍 or 👎, and it's saved in langsmith as feedback on the run that wrote it, under the key `thumbs`, with 1 or 0 and who it was. take the thumb away, and the feedback goes, too. the agent doesn't hear about any of it.

it also works on [what your agent posts by itself](#what-your-agent-posts-by-itself). if that conversation is a copy, its thread has to say which run wrote the post.

with an `api_key`, it just works. with a `secret`, or in another region, say where to save it:

```yaml
    feedback:
      key: ${LANGSMITH_API_KEY}
      url: https://eu.api.smith.langchain.com    # leave it out for the us
      project: 00000000-0000-0000-0000-000000000000    # the id of the agent's tracing project
```

langsmith's cloud takes feedback without `project` until february 15, 2027. after that, thumbs need it, with an `api_key` too.

### files with langsmith

a model that can't read pdfs fails on one, and fails again on every later message in that thread, because the pdf is still in it. if yours can't, say so, and the bot leaves them out:

```yaml
    pdfs: false
```

claude models with less than a million tokens of context stop at 100 pages for a whole thread. pictures and pdfs stay in the thread, so once it holds 30 MB of them, it takes no more.

to send a file, put a file or image block in the agent's message, or return one as the artifact of a tool. the model never sees an artifact:

```js
const report = tool(async () => ['the report is attached.', {
  type: 'file', mimeType: 'text/csv', data: base64, metadata: { filename: 'report.csv' },
}], { name: 'send_report', schema, responseFormat: 'content_and_artifact' })
```

in python, it's `mime_type`, `base64` and `filename`. the block needs the file itself. for one with only a `url`, people get the address, because kaskord doesn't fetch what a model points at.

### your own questions

```js
const colour = interrupt({ question: 'which colour?', options: ['red', 'blue'] })
```

that's two buttons, and `colour` is the text of the one that was clicked. leave out `options` to let people type. any other value is shown as it is.

### work that starts elsewhere

a nightly run can ask for a person, too. put the bot's name in the langgraph thread's metadata:

```json
{ "kaskord": "helper", "title": "nightly check" }
```

when that run pauses, it gets a discord thread in the bot's first channel, and the owner is pinged.

### what your agent posts by itself

an agent can also post in the channel with the bot's own token, without going through kaskord. a reply to such a post opens a thread under that reply, and the agent knows which post it's about. anything written in a thread under the post itself counts too. nobody has to tag the bot for either.

every reply gets a conversation of its own. in a channel with [`decide`](#when-people-talk-to-each-other), a later reply about the same thing goes to the thread that's already there. the bot shows it in that thread, answers there and pings whoever wrote it, and a thread under the later reply has the link. when the model isn't sure or is down, the reply stays on its own.

to let people talk to the run that wrote the post, put the link to it on that run's thread:

```json
{ "kaskord": "helper", "discord": "https://discord.com/channels/<server>/<channel>/<message>" }
```

make the text of the post the last thing the agent says there. each reply goes on from a copy of that conversation, up to the post. without that link, the agent gets the text of the post and starts fresh. claude can't copy a conversation, so there, everyone who replies to the post shares one thread under it.

langsmith can delete a scheduled run's thread when the run ends. to keep the conversation, save a copy of its messages in a new thread. put the run's id on it as `run`, next to `discord`, so [thumbs](#thumbs) on the post reach the run that wrote it.

work that starts in discord is marked the same way, so you can find it in langsmith: `kaskord`, `title` and `discord` (the link to the request) on the thread, and `discord_user` on each run.

## warp

```yaml
agent:
  warp:
    factory: your-factory-id          # from the factory's web address
    key: ${WARP_FACTORY_KEY}
    owner_key: ${WARP_OWNER_KEY}      # optional
    owner_key_for: [ben]              # optional
```

**two keys.** warp treats what's sent with a personal key as that person's own decision, and what's sent with the factory's key as nobody's. `owner_key` is the owner's, and it's used for what the owner writes or clicks. everyone else goes through `key`, with their name on the message.

**people who can decide for the owner.** a factory may turn down an ok that came through `key`. name someone in `owner_key_for`, and what they write or click goes with the owner's key too. warp then shows the owner as the sender, and the message still ends with their own name. only people from `people` can be named, not roles.

**what it costs.** each message wakes the factory, and warp charges for that. what one person writes within five seconds goes as one message.

**what you see.** the first thing said in a thread links to the run in warp. questions, reviews and blocked work from the factory's inbox get a thread, wherever the work started. when the factory wakes up for its own reasons, such as a finished check, you only hear about it if someone's needed or the work is done.

**when its connection drops.** warp ends a run when it loses the model halfway, and doesn't start it again. kaskord does, with one message of its own, and the reaction stays 👀. you only hear that it got stuck when it drops again right after.

**files.** the factory gets pictures with the first message, and short text as part of any message. warp's docs don't promise more. screenshots and files that its agents upload as artifacts come after the factory's next answer.

## claude (untested)

for [claude managed agents](https://platform.claude.com/docs/en/managed-agents/overview). it follows anthropic's docs and is tested against a stand-in, not yet against the real thing.

```yaml
agent:
  claude:
    agent: agent_...
    environment: env_...
    key: ${ANTHROPIC_API_KEY}
    vaults: [vlt_...]                 # optional. logins for its mcp servers
    workspace: wrkspc_...             # optional. only for the link to a session, when the key isn't from the default workspace
```

**approvals.** a tool with the `always_ask` policy asks here first, with **approve** and **reject**. typing something instead rejects, with your words as the reason.

**questions.** give the agent a custom tool whose input has a `question`, and `options` if you like. its calls become questions in the thread, and the answer is the tool's result. calls to your other custom tools are left to the program that runs them.

**files.** tell the agent to save what's for people in `/mnt/session/outputs/`. claude lists a file a few seconds later, so it can come a little after the answer. what people attach, other than pictures and short text, is uploaded to the key's workspace and stays there until you delete it.

**work that starts elsewhere.** put `kaskord: "<bot name>"` in a session's metadata. when that session needs a person, it gets a thread. sessions older than a week are left alone.

### try it with your key

```bash
git clone https://github.com/kastheco/kaskord && cd kaskord
corepack enable && pnpm install
ANTHROPIC_API_KEY=sk-ant-... pnpm test:claude
```

no discord needed. it makes a small agent on `claude-haiku-5-5` (`KASKORD_TEST_MODEL` picks another), has ten short conversations with it, says what they cost, and cleans up. if something fails, it prints what happened, without your key, so it can go straight into [an issue](https://github.com/kastheco/kaskord/issues).

## connect something else

any agent you can call from javascript works. put it in a file and name it in the config:

```yaml
agent:
  custom:
    file: ./my-agent.mjs               # from the folder the config is in
    url: https://agent.example.com    # everything else is yours, and goes to your file
    key: ${MY_AGENT_KEY}
```

the file's default export is a function. it gets those settings and the bot's name, and returns the agent: seven functions, and two numbers that say how often to look and how long to collect messages.

```js
export default (settings, bot) => ({
  every: 3000,
  settle: 1500,
  async start(message) {},            // someone tagged the bot. returns an id
  async send(id, message) {},         // someone wrote more
  async answer(id, ask, answer) {},   // someone answered a question
  async stop(id, person) {},
  async read(id) {},                  // everything there is to show
  async find(url) {},                 // after a restart: the id for a discord message
  async waiting() {},                 // ids of work that needs a person
  async fork(id, message, incoming) {}, // optional: start from a copy, up to one message
})
```

[`examples/agent.mjs`](../examples/agent.mjs) is a whole one you can run. [`src/agent.ts`](../src/agent.ts) says what goes in and out, and [`langsmith.ts`](../src/agents/langsmith.ts) shows how a real one does it.

two rules for ids: they fit in 40 characters, and if `read` gives a `page`, its address ends with the id.

**types and helpers.** run `npm install kaskord` in the same folder, and `npx kaskord` uses that copy. then your file can import from it:

- `MakeAgent` is the type of the function you export. on node 22.18 or newer, the file can be typescript.
- `turns` sorts a transcript into answers and thinking.
- `signed` adds who wrote a message, and `request` calls an api and repeats reads that fail.
- add a `refuse` function, and `message.files` has what people attach. it gets all files of a message, and returns for each one why it can't take it, or nothing. without it, the agent only gets pictures. `flaw` says what's wrong with a pdf.
- put `files` on an answer to send some. each has an `id`, a `name` and a `load` function that returns the bytes. if you know when it was made, add `at`, so old files stay out of a thread after a restart. `download` gets them from your own service, up to a size.
- add a `rate` function, and it hears about 👍 and 👎 on its answers.
- throw a `Refusal` to show its text in discord. other errors only go to the log.

<p align="center"><img src="assets/cord.svg" alt="" width="100%"></p>

## limits

| | |
| --- | --- |
| files from people | five at a time, up to 7.5 MB each and 18 MB together. [which kinds](#files) depends on the agent |
| files from the agent | ten for each answer, up to 20 MB each, because of discord. it tries five times to get and post one, and leaves out what isn't there after 40 seconds |
| approving with changes | not yet. reject, and say what to change |
| more than five questions at once | one text field for all of them. more than five approvals at once can't be answered from discord |
| more than 25 options | listed in the message, and you type the answer |
| speed | it looks for news every 3 seconds for langsmith and claude (untested) and 5 for warp, and less often once work runs longer than five minutes |

## when it won't start

it says why. a bot that can't sign in doesn't stop the others.

| it says | do this |
| --- | --- |
| `turn on message content intent` | it's in the [developer portal](https://discord.com/developers/applications), under **bot** |
| `its token is wrong` | copy the token again, from the same page |
| `can't see channel` | open the invite link it prints and start again. a private channel also has to let the bot in |
| `there is no role` | copy the role's id again. the bot runs, but that role lets nobody in |
| `missing from the environment` | add those names to `.env` |
| `put discord ids in quotes` | `"123"`, not `123` |

## work on it

```bash
pnpm install
pnpm test
```

the tests run the real discord.js against a small fake discord, and the langsmith side against a real local agent server. no accounts or keys needed. only [`pnpm test:claude`](#try-it-with-your-key) wants one.

`pnpm dev` runs it from the source. `pnpm typecheck` checks the types. pull requests are welcome.
