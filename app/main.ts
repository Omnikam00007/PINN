import OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import { mkdir, writeFile, readdir, readFile } from "node:fs/promises"; 
import { dirname ,join ,resolve ,relative} from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { LSPClient } from "./lsp_client";

const execAsync = promisify(exec);


// Tool definitions advertised to the model.
const tools: ChatCompletionTool[] = [
  {
    "type": "function",
    "function": {
      "name": "Skill",
      "description": "Load a skill's instructions into the conversation",
      "parameters": {
        "type": "object",
        "required": ["name"],
        "properties": {
          "name": { "type": "string", "description": "The name of the skill to use" },
          "args": { "type": "string", "description": "Optional arguments for the skill" }
        }
      }
    }
  }
  ,
  {
    type: "function",
    function: {
      name: "Read",
      description: "Read and return the contents of a file",
      parameters: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            description: "The path to the file to read",
          },
        },
        required: ["file_path"],
      },
    },
  },
  {
  type: "function",
  function: {
    name: "Write",
    description: "Write content to a file",
    parameters: {
      type: "object",
      required: ["file_path", "content"],
      properties: {
        file_path: {
          type: "string",
          description: "The path of the file to write to"
        },
        content: {
          type: "string",
          description: "The content to write to the file"
        }
      }
    }
  }
},
{
  type: "function",
  function: {
    name: "Bash",
    description: "Execute a shell command",
    parameters: {
      type: "object",
      required: ["command"],
      properties: {
        command: {
          type: "string",
          description: "The command to execute"
        }
      }
    }
  }
},
];


type Skill = {
  name: string;
  dirName: string;
  dir: string;
  description: string;
  context: string; // "fork" = run in a subagent
  body: string;
};
function unquote(value: string): string {
  return value.trim().replace(/^(['"])(.*)\1$/, "$2");
}
// Splits a SKILL.md into its frontmatter fields and its body.
function parseSkill(text: string, dirName: string): Omit<Skill, "dir"> {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const fields: Record<string, string> = {};
  let bodyStart = 0;

  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
    if (end !== -1) {
      for (const line of lines.slice(1, end)) {
        const idx = line.indexOf(":");
        if (idx !== -1) {
          fields[line.slice(0, idx).trim()] = unquote(line.slice(idx + 1));
        }
      }
      bodyStart = end + 1; // everything after the closing ---
    }
  }

  return {
    name: fields.name || dirName,
    dirName,
    description: fields.description || "",
    context: (fields.context || "").toLowerCase(),
    body: lines.slice(bodyStart).join("\n").trim(),
  };
}


// Every .claude/skills folder from the current directory up to the root, plus ~/.claude/skills.
function skillDirs(): string[] {
  const dirs: string[] = [];
  let dir = resolve(process.cwd());
  while (true) {
    dirs.push(join(dir, ".claude", "skills"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dirs.push(join(homedir(), ".claude", "skills"));
  return [...new Set(dirs)];
}


// Level 1 discovery: load every <skills dir>/<name>/SKILL.md (nearest folder wins).
async function loadSkills(): Promise<Skill[]> {
  const skills: Skill[] = [];
  const seen = new Set<string>();

  for (const skillsDir of skillDirs()) {
    let entries;
    try {
      entries = await readdir(skillsDir, { withFileTypes: true });
    } catch {
      continue; // folder doesn't exist
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const text = await readFile(join(skillsDir, entry.name, "SKILL.md"), "utf8");
                const skill: Skill = {
          ...parseSkill(text, entry.name),
          dir: join(skillsDir, entry.name),
        };
        if (!seen.has(skill.name)) {
          seen.add(skill.name);
          skills.push(skill);
        }
      } catch {
        // folder without a SKILL.md: skip it
      }
    }
  }

  console.error(`cwd: ${process.cwd()}`);
  console.error(`skills found: ${skills.map((s) => s.name).join(", ") || "(none)"}`);
  return skills;
}


// Replaces $ARGUMENTS, $ARGUMENTS[n] and $n in a skill body.
function substituteArguments(body: string, argsString: string): string {
  const args = argsString.split(/\s+/).filter(Boolean);
  return body.replace(
    /\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS|\$(\d+)/g,
    (_match, indexed, positional) => {
      const index = indexed ?? positional;
      if (index !== undefined) return args[Number(index)] ?? "";
      return argsString; // plain $ARGUMENTS
    },
  );
}

// Skills discovered at startup; read by the Skill tool.
let discoveredSkills: Skill[] = [];

const MODEL = "anthropic/claude-haiku-4.5";

// API client, created in main(); shared by the main agent and subagents.
let client: OpenAI;

// LSP client, connected in main() before the first model request and kept
// open for the whole run. null when no language server is configured.
let lspClient: LSPClient | null = null;

// Only advertised when an LSP client is connected.
const lspTool: ChatCompletionTool = {
  type: "function",
  function: {
    name: "LSP",
    description:
      "Returns the file, line, and character where a symbol is defined. " +
      "Point at the symbol's position in a file: line and character are both 1-based, as in an editor.",
    parameters: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: ["goToDefinition"],
        },
        filePath: {
          type: "string",
          description:
            "Absolute path, or a path relative to the agent's current working directory.",
        },
        line: {
          type: "integer",
          minimum: 1,
          description: "1-based line number of the symbol.",
        },
        character: {
          type: "integer",
          minimum: 1,
          description:
            "1-based character offset in UTF-16 code units (same as character count for ASCII).",
        },
      },
      required: ["operation", "filePath", "line", "character"],
    },
  },
};

// Tools for the main agent: the base tools, plus LSP when connected.
function mainTools(): ChatCompletionTool[] {
  return lspClient ? [...tools, lspTool] : tools;
}

// Subagents get every tool except Skill, so a forked skill can't
// re-invoke itself (which would fork again, forever).
function subagentTools(): ChatCompletionTool[] {
  return mainTools().filter(
    (t) => !(t.type === "function" && t.function.name === "Skill"),
  );
}

// Safety net so a misbehaving model can't loop until the tester times out.
const MAX_TURNS = 25;

// The agent loop: keeps calling the model and running its tool calls until
// it replies without tool calls, then returns that final text. Used for the
// main conversation and, with a fresh messages list, for each subagent.
async function runAgentLoop(
  messages: ChatCompletionMessageParam[],
  availableTools: ChatCompletionTool[] = mainTools(),
): Promise<string> {
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await client.chat.completions.create({
      model: MODEL,
      messages,
      tools: availableTools,
    });

    if (!response.choices || response.choices.length === 0) {
      throw new Error("no choices in response");
    }

    const message = response.choices[0].message;
    messages.push(message);

    const toolCalls = message.tool_calls;

    // No tool calls (missing or empty): this is the final answer.
    if (!toolCalls || toolCalls.length === 0) {
      return message.content ?? "";
    }

    // Execute every requested tool and feed the results back to the model.
    for (const toolCall of toolCalls) {
      let result: string;
      if (toolCall.type === "function") {
        console.error(`Tool call: ${toolCall.function.name}`);
        result = await executeTool(
          toolCall.function.name,
          toolCall.function.arguments,
        );
      } else {
        result = `Error: unsupported tool call type "${toolCall.type}"`;
      }
      messages.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: result,
      });
    }
  }
  console.error(`Agent loop stopped after ${MAX_TURNS} turns`);
  return "Error: the agent did not finish within the turn limit.";
}

// Runs one tool call and returns its result as a string for the model.
async function executeTool(name: string, rawArgs: string): Promise<string> {
  try {
    const args = JSON.parse(rawArgs);
    switch (name) {
      case "Read":
        return await Bun.file(args.file_path).text();
      case "Write": 
      {
        const filePath: string = args.file_path;
        const content: string = args.content;
        // Create parent folders if they don't exist yet.
        await mkdir(dirname(filePath), { recursive: true });
        // Creates the file if missing, overwrites it if it exists.
        await writeFile(filePath, content);
        return `Successfully wrote to ${filePath}`;
      }
      case "Bash": {
        const command: string = args.command;
        try {
          const { stdout, stderr } = await execAsync(command);
          // Empty string when the command succeeds silently (e.g. `rm file`).
          return stdout + stderr;
        } catch (err: any) {
          // Non-zero exit code: still return whatever output it produced.
          const output = `${err.stdout ?? ""}${err.stderr ?? ""}`;
          return `Error (exit code ${err.code ?? "unknown"}): ${output || err.message}`;
        }
      }
      case "Skill": {
        const skillName: string = args.name;
        const wanted = skillName.replace(/^\//, "").toLowerCase();
        const skill = discoveredSkills.find(
          (s) => s.name.toLowerCase() === wanted || s.dirName.toLowerCase() === wanted,
        );
        if (!skill) {
          const available = discoveredSkills.map((s) => s.name).join(", ") || "(none)";
          return `Error: unknown skill "${skillName}". Available skills: ${available}`;
        }
        const rel = relative(process.cwd(), skill.dir);
        const location = rel && !rel.startsWith("..") ? rel : skill.dir;
        const instructions =
          `Skill: ${skill.name} (located at ${location})\n` +
          `Paths in the instructions below are relative to that folder.\n\n` +
          substituteArguments(skill.body, args.args ?? "");

        if (skill.context === "fork") {
          // Subagent: a brand-new conversation holding only the skill's
          // instructions (not the user's question). Only its final answer
          // comes back to the main conversation.
          console.error(`Running skill ${skill.name} in a subagent`);
          const subMessages: ChatCompletionMessageParam[] = [
            {
              role: "user",
              content: substituteArguments(skill.body, args.args ?? ""),
            },
          ];
          const answer = await runAgentLoop(subMessages, subagentTools());
          console.error(`Subagent ${skill.name} returned: ${answer}`);
          return `Skill ${skill.name} ran in a separate context and returned: ${answer}`;
        }

        // Normal skill: its instructions go into the main conversation.
        return instructions;
      }
      case "LSP":
        // Placeholder: definition lookup comes in the next stage.
        return "LSP is not implemented yet";
      default:
        return `Error: unknown tool "${name}"`;
    }
  } catch (err) {
    // Report failures back to the model instead of crashing the loop.
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function main() {
  const [, , flag, prompt] = process.argv;
  const apiKey = process.env.OPENROUTER_API_KEY;
  const baseURL =
    process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1";

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is not set");
  }
  if (flag !== "-p" || !prompt) {
    throw new Error("error: -p flag is required");
  }

  client = new OpenAI({
    apiKey: apiKey,
    baseURL: baseURL,
  });

  // Connect the LSP client before the first model request; it stays open
  // for the whole run. Without a configured server, carry on without LSP.
  lspClient = await LSPClient.fromEnvironment();
  if (lspClient) {
    console.error("LSP client connected");
  }

    const skills = await loadSkills();

      discoveredSkills = skills;

   // Level 2: expand every leading "/skill" token, in order.
  // The first token that isn't a known skill ends the run; it and
  // everything after it become the shared argument text.
  const expanded: Skill[] = [];
  let argsString = prompt.trim();

  while (true) {
    const match = argsString.match(/^\/(\S+)(?:\s+|$)/);
    if (!match) break;
    const skill = skills.find((s) => s.name === match[1]);
    if (!skill) break; // unknown name: stays in the argument text
    expanded.push(skill);
    argsString = argsString.slice(match[0].length);
  }
  argsString = argsString.trim();

  // Conversation history, kept across loop iterations.
  const messages: ChatCompletionMessageParam[] = [];

  // Level 1: every skill's name + description goes in the system prompt.
  if (skills.length > 0) {
    const list = skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");
    messages.push({
      role: "system",
      content:
        `You have access to the following skills:\n\n${list}\n\n` +
        `If a skill matches the user's request, call the Skill tool with its name\n` +
        `and follow the instructions it returns.`,
    });
  }

  if (expanded.length > 0) {
    // One user message per expanded skill, each with the same arguments.
        for (const skill of expanded) {
      // Show the folder relative to the project root when it's inside it,
      // otherwise its absolute path (e.g. a skill under ~/.claude/skills).
      const rel = relative(process.cwd(), skill.dir);
      const location = rel && !rel.startsWith("..") ? rel : skill.dir;

      messages.push({
        role: "user",
        content:
          `Skill: ${skill.name} (located at ${location})\n` +
          `Paths in the instructions below are relative to that folder.\n\n` +
          substituteArguments(skill.body, argsString),
      });
    }
  } else {
    // No skill invoked: send the prompt as-is.
    messages.push({ role: "user", content: prompt });
  }
  const answer = await runAgentLoop(messages);

  // Exit explicitly once the answer is flushed: an open LSP connection
  // would otherwise keep the process running.
  process.stdout.write(answer + "\n", () => process.exit(0));
}

main();
