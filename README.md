[![progress-banner](https://backend.codecrafters.io/progress/claude-code/f3530aa7-3e71-41d5-a517-e9fae5378d72)](https://app.codecrafters.io/users/Omnikam00007?r=2qF)

# Build Your Own Claude Code (TypeScript)

My solution to the
["Build Your own Claude Code" Challenge](https://codecrafters.io/challenges/claude-code)
on CodeCrafters: a small AI coding assistant that talks to an LLM through an
OpenAI-compatible API, runs tools on its behalf in an agent loop, and supports
Claude Code–style **skills**, including slash commands, arguments, bundled
scripts, model-invoked skills and subagents.

Everything lives in [`app/main.ts`](app/main.ts).

## Features

### Agent loop
The program keeps a `messages` conversation and repeatedly:

1. sends it, together with the tool definitions, to the model;
2. appends the model's reply;
3. if the reply has `tool_calls`, runs each tool and appends a
   `{ role: "tool", tool_call_id, content }` message with the result;
4. stops when the model replies without tool calls, and prints that text.

The loop is the `runAgentLoop(messages, tools)` function, so it can be reused
for subagents. It is capped at 25 turns so a misbehaving model can't loop
forever.

### Tools

| Tool    | Arguments              | What it does                                                                 |
| ------- | ---------------------- | ---------------------------------------------------------------------------- |
| `Read`  | `file_path`            | Returns the file's contents.                                                 |
| `Write` | `file_path`, `content` | Creates or overwrites the file (creating parent folders if needed).          |
| `Bash`  | `command`              | Runs the command in a shell and returns stdout + stderr, or an error with the exit code. |
| `Skill` | `name`, `args?`        | Loads a skill's instructions, or runs it in a subagent (see below).          |
| `LSP`   | `operation`, `filePath`, `line`, `character` | Finds where a symbol is defined (`goToDefinition`; 1-based line/character). Only offered when a language server is connected. Currently returns a placeholder. |

Tool failures are returned to the model as `Error: …` text instead of crashing
the program, so the model can recover.

### Skills
Skills are folders containing a `SKILL.md` with YAML-style frontmatter:

```markdown
---
name: apple
description: Use this skill when the user asks for the database migration status.
context: fork        # optional: run in a subagent
---

Instructions for the model go here. $ARGUMENTS, $0, $1 … are placeholders.
```

**Discovery.** Skills are loaded from `.claude/skills/<name>/SKILL.md` in the
current directory, every parent directory, and `~/.claude/skills` (the nearest
one wins on name clashes).

**Progressive disclosure.**

- **Level 1 – catalog:** every skill's `name` and `description` goes into the
  system prompt, which tells the model to call the `Skill` tool when one fits.
- **Level 2 – body:** a skill's instructions are only loaded when it is invoked,
  by the user (`/name`) or by the model (`Skill` tool).
- **Level 3 – bundled files:** loaded instructions are prefixed with the
  skill's folder (`Skill: apple (located at .claude/skills/apple)`), so relative
  paths like `scripts/checksum.sh` resolve and the model can run them with
  `Bash`.

**Slash commands.** A prompt starting with `/name` sends that skill's body in
place of the raw prompt. Several skills can be stacked:

| Prompt                 | Expanded skills | `$ARGUMENTS`  |
| ---------------------- | --------------- | ------------- |
| `/apple /grape 4127`   | apple, grape    | `4127`        |
| `/apple 4127 /grape`   | apple           | `4127 /grape` |
| `/apple /pear 4127` *(no `pear` skill)* | apple | `/pear 4127` |

Each expanded skill becomes its own user message.

**Arguments.** Placeholders in a body are filled before it is sent:

| Placeholder                    | Replaced with                       |
| ------------------------------ | ----------------------------------- |
| `$ARGUMENTS`                   | everything after the skill name(s)  |
| `$ARGUMENTS[0]`, `$ARGUMENTS[1]` … | one argument, by zero-based position |
| `$0`, `$1` …                   | shorthand for the same              |

**Model-invoked skills.** With a plain-language prompt, the model matches it
against the descriptions in the catalog and calls `Skill` with the right name;
the body is returned as the tool result.

**Subagents.** A skill with `context: fork` runs in a separate conversation:
`runAgentLoop` is called again with a fresh `messages` list holding only the
skill's body (not the user's question). Only the subagent's final answer goes
back to the main conversation, as
`Skill <name> ran in a separate context and returned: <answer>`.
Subagents get every tool except `Skill`, so a forked skill can't recursively
fork itself.

### Language server (LSP)
At startup the program connects the supplied client in
[`app/lsp_client.ts`](app/lsp_client.ts) with `LSPClient.fromEnvironment()`,
before the first model request, and logs `LSP client connected` to stderr.
The connection stays open for the whole run. When a server is configured,
every model request (including subagents) advertises the `LSP` tool;
otherwise the agent runs with its other tools only. The `goToDefinition`
handler currently returns `LSP is not implemented yet`. Real lookups through
the language server come in the next stage.

## Running locally

Requirements: [Bun](https://bun.sh) 1.3 and an OpenRouter API key.

```sh
bun install
export OPENROUTER_API_KEY=your-key        # required
export OPENROUTER_BASE_URL=...            # optional, defaults to https://openrouter.ai/api/v1

./your_program.sh -p "What is the content of README.md?"
./your_program.sh -p "/apple staging eu-west"
```

The model used is `anthropic/claude-haiku-4.5`.

**Output:** only the model's final answer goes to stdout. Debug information
(discovered skills, tool calls, subagent results) goes to stderr, so it never
interferes with the output the tests check.

## Submitting

```sh
codecrafters test     # run the tests for the current stage
codecrafters submit   # submit to CodeCrafters
```
