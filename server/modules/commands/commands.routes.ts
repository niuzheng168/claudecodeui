// @ts-nocheck -- temporary while command handlers are extracted into the injected service.
import path from "path";

import express from "express";

import { providerCapabilitiesService } from "@/modules/providers/index.js";
import { parseFrontMatter } from "@/shared/index.js";

type CommandsRouterDependencies = {
  fileSystem: typeof import('node:fs/promises');
  homeDirectory(): string;
  appRoot: string;
  models: typeof import('../providers/index.js').providerModelsService;
  capabilities?: Pick<typeof providerCapabilitiesService, 'getProviderCapabilities'>;
  /** Claude Code's own commands for Claude chats; absent lists none. */
  claudeNativeCommands?: () => Promise<Array<{ name: string; description: string }>>;
  runtime: {
    uptime(): number;
    memoryUsage(): NodeJS.MemoryUsage;
    version: string;
    platform: NodeJS.Platform;
    pid: number;
  };
};

/**
 * Fills a custom command's `$ARGUMENTS` with `argumentsText` and `$1`, `$2`, …
 * with the matching `args` token; a `$N` with no token is left as written.
 * One pass with a replacer function, so the user's text is inserted literally:
 * `$&`/`$$` in it are not replacement patterns, and a `$1` it contains is not
 * substituted again.
 */
function substituteCommandArguments(template: string, argumentsText: string, args: unknown[]): string {
  return template.replace(/\$ARGUMENTS|\$([1-9]\d*)\b/g, (placeholder, position?: string) => {
    if (position === undefined) {
      return argumentsText;
    }
    const value = args[Number(position) - 1];
    return value === undefined ? placeholder : String(value);
  });
}

/** Creates Commands routes around explicit filesystem, model-catalog, and runtime adapters. */
export function createCommandsRouter(dependencies: CommandsRouterDependencies): express.Router {
const fs = dependencies.fileSystem;
const os = { homedir: dependencies.homeDirectory };
const APP_ROOT = dependencies.appRoot;
const providerModelsService = dependencies.models;
const capabilitiesService = dependencies.capabilities ?? providerCapabilitiesService;
const process = dependencies.runtime;
const router = express.Router();

const MODEL_PROVIDERS = ["claude", "cursor", "codex", "opencode", "antigravity", "copilot"];

const MODEL_PROVIDER_LABELS = {
  claude: "Claude",
  cursor: "Cursor",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Google Antigravity",
  copilot: "GitHub Copilot",
};

const MEMORY_FILES_BY_PROVIDER = {
  claude: ["CLAUDE.md"],
  codex: ["AGENTS.md"],
  antigravity: ["AGENTS.md", "GEMINI.md"],
  cursor: ["AGENTS.md", ".cursorrules"],
  opencode: ["AGENTS.md"],
  copilot: ["AGENTS.md", ".github/copilot-instructions.md"],
};

const readModelProvider = (value) => {
  if (typeof value !== "string") {
    return "claude";
  }

  const normalized = value.trim().toLowerCase();
  return MODEL_PROVIDERS.includes(normalized) ? normalized : "claude";
};

/**
 * Resolves the model a command should report.
 *
 * `context.model` is what the composer would send right now, so it stands in
 * for a chat that has no session row yet; the service prefers the session's own
 * recorded model whenever there is one.
 */
const resolveCommandModel = async (modelsService, provider, context) => {
  const resolved = await modelsService.resolveSessionModel(provider, {
    sessionId: context?.sessionId,
    requestedModel: context?.model,
  });
  return resolved.model;
};

const executeModelsCommand = async (args, context, modelsService) => {
  const currentProvider = readModelProvider(context?.provider);
  const catalog = await modelsService.getProviderModels(currentProvider);
  const currentModel = await resolveCommandModel(modelsService, currentProvider, context);
  const availableModels = catalog.OPTIONS.map((option) => option.value);
  const availableOptions = catalog.OPTIONS.map((option) => ({
    value: option.value,
    label: option.label,
    description: option.description,
    recordId: option.recordId,
    isCustom: option.isCustom,
  }));

  return {
    type: "builtin",
    action: "models",
    data: {
      current: {
        provider: currentProvider,
        providerLabel: MODEL_PROVIDER_LABELS[currentProvider],
        model: currentModel,
      },
      available: {
        [currentProvider]: availableModels,
      },
      availableModels,
      availableOptions,
      defaultModel: catalog.DEFAULT,
      message: `Current model: ${currentModel}`,
    },
  };
};

/**
 * Recursively scan directory for command files (.md)
 * @param {string} dir - Directory to scan
 * @param {string} baseDir - Base directory for relative paths
 * @param {string} namespace - Namespace for commands (e.g., 'project', 'user')
 * @returns {Promise<Array>} Array of command objects
 */
async function scanCommandsDirectory(dir, baseDir, namespace) {
  const commands = [];

  try {
    // Check if directory exists
    await fs.access(dir);

    const entries = await fs.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        // Recursively scan subdirectories
        const subCommands = await scanCommandsDirectory(
          fullPath,
          baseDir,
          namespace,
        );
        commands.push(...subCommands);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        // Parse markdown file for metadata
        try {
          const content = await fs.readFile(fullPath, "utf8");
          const { data: frontmatter, content: commandContent } =
            parseFrontMatter(content);

          // Calculate relative path from baseDir for command name
          const relativePath = path.relative(baseDir, fullPath);
          // Remove .md extension and convert to command name
          const commandName =
            "/" + relativePath.replace(/\.md$/, "").replace(/\\/g, "/");

          // Extract description from frontmatter or first line of content
          let description = frontmatter.description || "";
          if (!description) {
            const firstLine = commandContent.trim().split("\n")[0];
            description = firstLine.replace(/^#+\s*/, "").trim();
          }

          commands.push({
            name: commandName,
            path: fullPath,
            relativePath,
            description,
            namespace,
            metadata: frontmatter,
          });
        } catch (err) {
          console.error(`Error parsing command file ${fullPath}:`, err.message);
        }
      }
    }
  } catch (err) {
    // Directory doesn't exist or can't be accessed - this is okay
    if (err.code !== "ENOENT" && err.code !== "EACCES") {
      console.error(`Error scanning directory ${dir}:`, err.message);
    }
  }

  return commands;
}

const getBuiltInCommandsForProvider = (provider) => {
  const capabilities = capabilitiesService.getProviderCapabilities(provider);
  const label = MODEL_PROVIDER_LABELS[provider] || "Codey";
  const memoryFiles = MEMORY_FILES_BY_PROVIDER[provider] || ["AGENTS.md"];
  const memoryLabel = memoryFiles.join(" / ");

  const commands = [
    {
      name: "/help",
      description: `Show available commands and help for ${label}`,
      namespace: "builtin",
      metadata: { type: "builtin" },
    },
    {
      name: "/models",
      description: "View available models for the current provider",
      namespace: "builtin",
      metadata: { type: "builtin" },
    },
  ];

  if (capabilities?.supportsContextClearing) {
    commands.push({
      name: "/clear",
      description: "Clear this session's context and keep its history",
      namespace: "builtin",
      metadata: { type: "builtin" },
    });
  }

  if (capabilities?.supportsTokenUsage !== false) {
    commands.push({
      name: "/cost",
      description: "Display token usage information",
      namespace: "builtin",
      metadata: { type: "builtin" },
    });
  }

  if (capabilities?.supportsSessionForking) {
    commands.push({
      name: "/fork",
      description: "Fork this conversation into a new session",
      namespace: "builtin",
      metadata: { type: "builtin" },
    });
  }

  if (capabilities?.supportsSideQuestions) {
    commands.push({
      name: "/btw",
      description: "Ask a side question without interrupting the main conversation",
      namespace: "builtin",
      metadata: { type: "builtin", completeOnly: true },
    });
  }

  commands.push(
    {
      name: "/memory",
      description: `Open ${memoryLabel} instructions file for editing`,
      namespace: "builtin",
      metadata: { type: "builtin", memoryFile: memoryLabel },
    },
    {
      name: "/config",
      description: "Open settings and configuration",
      namespace: "builtin",
      metadata: { type: "builtin" },
    },
    {
      name: "/status",
      description: "Show system status and version information",
      namespace: "builtin",
      metadata: { type: "builtin" },
    },
  );

  return commands;
};

const getProviderNativeCommands = (provider) => {
  const capabilities = capabilitiesService.getProviderCapabilities(provider);
  const label = MODEL_PROVIDER_LABELS[provider] || provider;
  const commands = [];

  if (provider === "codex") {
    commands.push(
      {
        name: "/goal",
        description: "Set, view, pause or resume a persistent Codex goal",
        namespace: "builtin",
        metadata: { type: "native", provider: "codex" },
      },
      {
        name: "/plan",
        description: "Toggle Codex Plan Mode, or /plan <prompt> to plan a task",
        namespace: "builtin",
        metadata: { type: "native", provider: "codex" },
      },
      {
        name: "/compact",
        description: "Compact this Codex conversation context to free up space",
        namespace: "builtin",
        metadata: { type: "native", provider: "codex" },
      },
      {
        name: "/review",
        description: "Review uncommitted changes, a base branch, or a commit with Codex",
        namespace: "builtin",
        metadata: { type: "native", provider: "codex" },
      },
    );
    return commands;
  }

  if (provider === "antigravity") {
    commands.push(
      {
        name: "/swarm",
        description: "Run a multi-agent swarm working in parallel through a shared message board, or /swarm board to open the live board",
        namespace: "builtin",
        metadata: { type: "native", provider: "antigravity", completeOnly: true },
      },
      {
        name: "/plan",
        description: "Toggle Antigravity Plan Mode, or /plan <prompt> to plan a task",
        namespace: "builtin",
        metadata: { type: "native", provider: "antigravity" },
      },
      {
        name: "/compact",
        description: "Compact this Antigravity conversation context to free up space",
        namespace: "builtin",
        metadata: { type: "native", provider: "antigravity" },
      },
    );
    return commands;
  }

  if (provider === "copilot") {
    // Copilot's own commands that make sense in a chat. Ones that only take a
    // prompt are completed for the user to write it.
    const native = (name, description, completeOnly = false) => ({
      name, description, namespace: "builtin",
      metadata: { type: "native", provider: "copilot", ...(completeOnly ? { completeOnly: true } : {}) },
    });
    return [
      native("/plan", "Toggle Copilot Plan Mode, or /plan <prompt> to plan a task"),
      native("/compact", "Compact this Copilot conversation context to free up space"),
      native("/autopilot", "Have Copilot work on an objective until it is done: /autopilot <objective>", true),
      native("/fleet", "Split a task over parallel subagents: /fleet <prompt>", true),
      native("/research", "Run a deep research investigation with GitHub and web sources: /research <topic>", true),
      native("/review", "Run Copilot's code review agent on your changes"),
      native("/security-review", "Scan uncommitted changes for security vulnerabilities"),
      native("/every", "Schedule a recurring prompt for this session: /every <interval> <prompt>", true),
      native("/after", "Schedule a one-time prompt for this session: /after <delay> <prompt>", true),
      native("/init", "Write or improve this repository's Copilot instructions"),
      native("/context", "Show what fills Copilot's context window"),
    ];
  }

  if (capabilities?.permissionModes?.includes("plan")) {
    commands.push({
      name: "/plan",
      description: `Toggle ${label} Plan Mode, or /plan <prompt> to plan a task`,
      namespace: "builtin",
      metadata: { type: "native", provider },
    });
  }

  return commands;
};

/**
 * Claude Code's own commands for a Claude chat. The composer sends them to
 * Claude as an ordinary message, so they only take names Codey's built-ins
 * leave free (`/cost`, `/status`, `/help`...), and `/goal` stays the Codex
 * command. When discovery fails the built-ins are listed on their own.
 */
const listClaudeNativeCommands = async (existingNames) => {
  let discovered = [];
  try {
    discovered = (await dependencies.claudeNativeCommands?.()) ?? [];
  } catch (error) {
    console.warn("Error listing Claude Code commands:", error?.message ?? error);
  }
  const reserved = new Set([...existingNames, "/goal"]);
  return discovered
    .filter((command) => !reserved.has(command.name))
    .map((command) => ({
      name: command.name,
      description: command.description,
      namespace: "builtin",
      metadata: { type: "native", provider: "claude" },
    }));
};

const commandsForProvider = async (provider) => {
  const builtIns = getBuiltInCommandsForProvider(provider);
  const native = getProviderNativeCommands(provider);
  if (provider !== "claude") {
    return [...builtIns, ...native];
  }
  const existingNames = new Set([...builtIns, ...native].map((command) => command.name));
  const discoveredClaude = await listClaudeNativeCommands(existingNames);
  return [...builtIns, ...native, ...discoveredClaude];
};

/**
 * Built-in command handlers
 * Each handler returns { type: 'builtin', action: string, data: any }
 */
const builtInHandlers = {
  "/help": async (args, context) => {
    const availableCommands = await commandsForProvider(readModelProvider(context?.provider));
    const helpText = `# ${MODEL_PROVIDER_LABELS[readModelProvider(context?.provider)]} Commands

## Built-in Commands

${availableCommands
  .map(
    (cmd) => `### ${cmd.name}
${cmd.description}
`,
  )
  .join("\n")}

## Custom Commands

Custom commands can be created in:
- Project: \`.claude/commands/\` (project-specific)
- User: \`~/.claude/commands/\` (available in all projects)

### Command Syntax

- **Arguments**: Use \`$ARGUMENTS\` for all args or \`$1\`, \`$2\`, etc. for positional
- **File Includes**: Use \`@filename\` to include file contents
- **Bash Commands**: Use \`!command\` to execute bash commands

### Examples

\`\`\`markdown
/mycommand arg1 arg2
\`\`\`
`;

    return {
      type: "builtin",
      action: "help",
      data: {
        content: helpText,
        format: "markdown",
        commands: availableCommands.map((command) => ({
          name: command.name,
          description: command.description,
          namespace: command.namespace,
        })),
      },
    };
  },

  "/models": (args, context) => executeModelsCommand(args, context, providerModelsService),

  "/cost": async (args, context) => {
    const tokenUsage = context?.tokenUsage || {};
    const provider = readModelProvider(context?.provider);
    const model = await resolveCommandModel(providerModelsService, provider, context);

    const reportedUsed =
      Number(
        tokenUsage.used ?? tokenUsage.totalUsed ?? tokenUsage.total_tokens ?? 0,
      ) || 0;
    const total =
      Number(
        tokenUsage.total ??
          tokenUsage.contextWindow ??
          0,
      ) || 0;
    const normalizedInputValue =
      tokenUsage.inputTokens ??
      tokenUsage.input ??
      tokenUsage.cumulativeInputTokens ??
      tokenUsage.breakdown?.input ??
      tokenUsage.promptTokens;
    const directInputTokens =
      Number(
        normalizedInputValue ??
          tokenUsage.input_tokens ??
          0
      ) || 0;
    const cacheReadTokens =
      Number(
        tokenUsage.cacheReadTokens ??
          tokenUsage.cache_read_input_tokens ??
          tokenUsage.cacheReadInputTokens ??
          0,
      ) || 0;
    const cacheCreationTokens =
      Number(
        tokenUsage.cacheCreationTokens ??
          tokenUsage.cache_creation_input_tokens ??
          tokenUsage.cacheCreationInputTokens ??
          0,
      ) || 0;
    const inputTokens = normalizedInputValue == null
      ? directInputTokens + cacheReadTokens + cacheCreationTokens
      : directInputTokens;
    const outputTokens =
      Number(
        tokenUsage.outputTokens ??
          tokenUsage.output ??
          tokenUsage.output_tokens ??
          tokenUsage.cumulativeOutputTokens ??
          tokenUsage.breakdown?.output ??
          tokenUsage.completionTokens ??
          0,
      ) || 0;
    const computedUsed = inputTokens + outputTokens;
    const hasTokenBreakdown = computedUsed > 0;
    const used = Math.max(reportedUsed, computedUsed);

    return {
      type: "builtin",
      action: "cost",
      data: {
        tokenUsage: {
          used,
          total,
          // Every request of the session, for providers that report it.
          ...(Number.isFinite(tokenUsage.sessionTokens) ? { sessionTokens: tokenUsage.sessionTokens } : {}),
        },
        ...(hasTokenBreakdown
          ? {
              tokenBreakdown: {
                input: inputTokens,
                output: outputTokens,
              },
            }
          : {}),
        provider,
        model,
      },
    };
  },

  "/status": async (args, context) => {
    // Read version from package.json
    const packageJsonPath = path.join(APP_ROOT, "package.json");
    let version = "unknown";
    let packageName = "claude-code-ui";

    try {
      const packageJson = JSON.parse(
        await fs.readFile(packageJsonPath, "utf8"),
      );
      version = packageJson.version;
      packageName = packageJson.name;
    } catch (err) {
      console.error("Error reading package.json:", err);
    }

    const uptime = process.uptime();
    const uptimeMinutes = Math.floor(uptime / 60);
    const uptimeHours = Math.floor(uptimeMinutes / 60);
    const uptimeFormatted =
      uptimeHours > 0
        ? `${uptimeHours}h ${uptimeMinutes % 60}m`
        : `${uptimeMinutes}m`;

    const statusProvider = readModelProvider(context?.provider);
    const model = await resolveCommandModel(providerModelsService, statusProvider, context);
    const memoryUsage = process.memoryUsage();

    return {
      type: "builtin",
      action: "status",
      data: {
        version,
        packageName,
        uptime: uptimeFormatted,
        uptimeSeconds: Math.floor(uptime),
        model,
        provider: statusProvider,
        nodeVersion: process.version,
        platform: process.platform,
        pid: process.pid,
        memoryUsage: {
          rssMb: Math.round(memoryUsage.rss / 1024 / 1024),
          heapUsedMb: Math.round(memoryUsage.heapUsed / 1024 / 1024),
          heapTotalMb: Math.round(memoryUsage.heapTotal / 1024 / 1024),
        },
      },
    };
  },

  "/memory": async (args, context) => {
    const projectPath = context?.projectPath;
    const provider = readModelProvider(context?.provider);
    const candidateFiles = MEMORY_FILES_BY_PROVIDER[provider] || ["AGENTS.md"];
    const primaryFile = candidateFiles[0];

    if (!projectPath) {
      return {
        type: "builtin",
        action: "memory",
        data: {
          error: "No project selected",
          message: `Please select a project to access its ${primaryFile} file`,
        },
      };
    }

    let resolvedFile = primaryFile;
    let resolvedPath = path.join(projectPath, primaryFile);
    let exists = false;
    for (const candidate of candidateFiles) {
      const candidatePath = path.join(projectPath, candidate);
      try {
        await fs.access(candidatePath);
        resolvedFile = candidate;
        resolvedPath = candidatePath;
        exists = true;
        break;
      } catch {
        // Try next candidate
      }
    }

    return {
      type: "builtin",
      action: "memory",
      data: {
        path: resolvedPath,
        file: resolvedFile,
        exists,
        message: exists
          ? `Opening ${resolvedFile} at ${resolvedPath}`
          : `${resolvedFile} not found at ${resolvedPath}. Create it to store project-specific instructions.`,
      },
    };
  },

  "/fork": async (args, context, rawArgs) => {
    const title = typeof rawArgs === "string" && rawArgs.trim()
      ? rawArgs.trim()
      : args.join(" ").trim() || undefined;
    return {
      type: "builtin",
      action: "fork",
      data: {
        ...(title ? { title } : {}),
        message: "Forking session...",
      },
    };
  },

  // The session itself is cleared by the client through the providers
  // module's clear-context route, which owns sessions; this only names the
  // action, like "/config" does for the settings screen.
  "/clear": async () => {
    return {
      type: "builtin",
      action: "clear",
      data: {},
    };
  },

  "/config": async (args, context) => {
    return {
      type: "builtin",
      action: "config",
      data: {
        message: "Opening settings...",
      },
    };
  },
};

/**
 * POST /api/commands/list
 * List all available commands from project and user directories
 */
router.post("/list", async (req, res) => {
  try {
    const { projectPath, provider } = req.body;
    const availableCommands = await commandsForProvider(readModelProvider(provider));
    const allCommands = [...availableCommands];

    // Scan project-level commands (.claude/commands/)
    if (projectPath) {
      const projectCommandsDir = path.join(projectPath, ".claude", "commands");
      const projectCommands = await scanCommandsDirectory(
        projectCommandsDir,
        projectCommandsDir,
        "project",
      );
      allCommands.push(...projectCommands);
    }

    // Scan user-level commands (~/.claude/commands/)
    const homeDir = os.homedir();
    const userCommandsDir = path.join(homeDir, ".claude", "commands");
    const userCommands = await scanCommandsDirectory(
      userCommandsDir,
      userCommandsDir,
      "user",
    );
    allCommands.push(...userCommands);

    // Separate built-in and custom commands
    const customCommands = allCommands.filter(
      (cmd) => cmd.namespace !== "builtin",
    );

    // Sort commands alphabetically by name
    customCommands.sort((a, b) => a.name.localeCompare(b.name));

    res.json({
      builtIn: availableCommands,
      custom: customCommands,
      count: allCommands.length,
    });
  } catch (error) {
    console.error("Error listing commands:", error);
    res.status(500).json({
      error: "Failed to list commands",
      message: error.message,
    });
  }
});

/**
 * POST /api/commands/execute
 * Execute a command with argument replacement
 * This endpoint prepares the command content but doesn't execute bash commands yet
 * (that will be handled in the command parser utility)
 * Body: `args` holds the whitespace-split tokens for `$1`, `$2`, …; the optional
 * `rawArgs` holds the untouched text after the command name for `$ARGUMENTS`.
 */
router.post("/execute", async (req, res) => {
  try {
    const { commandName, commandPath, rawArgs, context = {} } = req.body;
    // A client that sends only `rawArgs` still gets `$1`, `$2`, … from its
    // whitespace-split tokens.
    const args = req.body.args
      ?? (typeof rawArgs === "string" && rawArgs.trim() ? rawArgs.trim().split(/\s+/) : []);

    if (!commandName) {
      return res.status(400).json({
        error: "Command name is required",
      });
    }

    // Handle built-in commands
    const handler = builtInHandlers[commandName];
    if (handler) {
      try {
        const result = await handler(args, context, rawArgs);
        return res.json({
          ...result,
          command: commandName,
        });
      } catch (error) {
        console.error(
          `Error executing built-in command ${commandName}:`,
          error,
        );
        return res.status(500).json({
          error: "Command execution failed",
          message: error.message,
          command: commandName,
        });
      }
    }

    // Handle custom commands
    if (!commandPath) {
      return res.status(400).json({
        error: "Command path is required for custom commands",
      });
    }

    // Load command content
    // Security: validate commandPath is within allowed directories
    {
      const resolvedPath = path.resolve(commandPath);
      const userBase = path.resolve(
        path.join(os.homedir(), ".claude", "commands"),
      );
      const projectBase = context?.projectPath
        ? path.resolve(path.join(context.projectPath, ".claude", "commands"))
        : null;
      const isUnder = (base) => {
        const rel = path.relative(base, resolvedPath);
        return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
      };
      if (!(isUnder(userBase) || (projectBase && isUnder(projectBase)))) {
        return res.status(403).json({
          error: "Access denied",
          message: "Command must be in .claude/commands directory",
        });
      }
    }
    const content = await fs.readFile(commandPath, "utf8");
    const { data: metadata, content: commandContent } =
      parseFrontMatter(content);
    // `$ARGUMENTS` gets the raw text typed after the command name (line breaks
    // and spacing kept, as in the Claude Code CLI). Clients that send only the
    // token list get the tokens joined with spaces.
    const argumentsText = typeof rawArgs === "string" ? rawArgs : args.join(" ");
    const processedContent = substituteCommandArguments(commandContent, argumentsText, args);

    res.json({
      type: "custom",
      command: commandName,
      content: processedContent,
      metadata,
      hasFileIncludes: processedContent.includes("@"),
      hasBashCommands: processedContent.includes("!"),
    });
  } catch (error) {
    if (error.code === "ENOENT") {
      return res.status(404).json({
        error: "Command not found",
        message: `Command file not found: ${req.body.commandPath}`,
      });
    }

    console.error("Error executing command:", error);
    res.status(500).json({
      error: "Failed to execute command",
      message: error.message,
    });
  }
});

return router;
}
