# MCP Tools & Servers

This document explains how **tools** (via **Model Context Protocol / MCP servers**) are **discovered**, **installed**, **configured**, and **used at runtime** in 5ire.

## What “tools” are in 5ire

In 5ire, “tools” are capabilities exposed by one or more MCP servers (local or remote). At runtime, 5ire:

- **Connects** to configured MCP servers
- **Lists** their tools (and prompts, if supported)
- **Passes** the available tools to supported chat providers/models
- **Executes** tool calls through the MCP client when the model requests them

## Sources of MCP servers (presets / library)

5ire can add MCP servers from three places:

### 1) Marketplace (“server library”)

The Tools “Market” UI fetches a curated list of servers from:

- `https://mcpsvr.com/servers.json` (see `src/stores/useMCPServerMarketStore.ts`)

You can also open external directories from the UI (e.g. Higress / Composio markets).

### 2) One‑click install links (deep links)

5ire registers a custom protocol (`app.5ire://` in production, `dev.5ire://` in development). A deep link like:

- `app.5ire://install-tool#<base64-json>`

will open 5ire and trigger an install dialog for the encoded server definition (see `src/main/main.ts` and `src/renderer/components/ToolSetup.tsx`).

### 3) Manual creation (local or remote)

From the Tools page you can add:

- **Local servers**: command + args + env
- **Remote servers**: URL + headers

(see `src/renderer/pages/tool/LocalServerEditDialog.tsx` and `src/renderer/pages/tool/RemoteServerEditDialog.tsx`)

### (Optional) Built-in examples (developer reference)

There is also a curated list of example server definitions in `src/mcp.config.ts`. This file is useful as a reference when authoring server entries, but the app’s active runtime configuration still comes from the user’s persisted `mcp.json` (described below).

## Where MCP configuration lives

5ire stores the MCP configuration in the Electron **userData** folder as:

- `mcp.json`

In code, the path is:

- `app.getPath("userData")/mcp.json` (see `src/main/mcp.ts`)

Typical locations:

- **macOS**: `~/Library/Application Support/5ire/mcp.json`
- **Windows**: `%APPDATA%\\5ire\\mcp.json`
- **Linux**: `~/.config/5ire/mcp.json`

Notes:

- The config format is `IMCPConfig` (`src/types/mcp.d.ts`).
- There is a migration from older `servers: []` to `mcpServers: {}` (`src/main/mcp.ts#getConfig`).
- Server entries are keyed by `server.key` inside `mcpServers`.

## Server types

### Local servers (stdio)

Local servers are started as subprocesses and connected via MCP stdio transport.

Example shape:

```json
{
  "key": "FileSystem",
  "type": "local",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-filesystem", "{{dirs@list::Allowed directories}}"],
  "env": {},
  "isActive": false,
  "approvalPolicy": "always"
}
```

How “libraries” are managed:

- **Node-based servers** are typically executed with `npx …` (downloaded/cached via npm).
- **Python-based servers** are typically executed with `uvx …` (downloaded/cached via uv’s tool runtime).

5ire does **not** bundle these servers. It invokes the configured `command` and `args` at activation time.

### Remote servers (HTTP / SSE)

Remote servers are contacted over the network:

- If the configured `url` ends with `sse`, 5ire uses SSE transport first.
- Otherwise, it uses Streamable HTTP transport first.
- If the first transport fails, it falls back to the other (see `src/main/mcp.ts#activate`).

Example shape:

```json
{
  "key": "MyRemoteServer",
  "type": "remote",
  "url": "https://example.com/mcp",
  "headers": { "Authorization": "Bearer {{token@string::API token}}" },
  "isActive": false,
  "approvalPolicy": "always"
}
```

## Parameter placeholders (install-time templating)

Marketplace installs and deep-link installs can include placeholders inside:

- `args`
- `env` values
- `headers` values

Placeholder format:

- `{{name@type::description}}`

Supported types used by the UI:

- `string`
- `number`
- `list` (for args only; expands into multiple argv entries)

The install dialog will render input fields for these placeholders and produce a final, concrete server config (see `src/renderer/pages/tool/InstallDialog.tsx` and `src/utils/mcp.ts`).

## Activation, discovery, and tool execution flow

### 1) Initialization

Renderer triggers MCP startup via IPC:

- `window.electron.mcp.init()` → main handler `mcp-init` (see `src/main/main.ts`)

Main process then:

- Loads the saved config from `mcp.json`
- Auto-activates any servers marked `isActive: true`
- Notifies the renderer via `mcp-server-loaded`

### 2) Listing tools

When listing tools, 5ire prefixes each tool name with its server key:

- `"<serverKey>--<toolName>"`

(see `src/main/mcp.ts#listTools`)

This ensures tool names remain unique across multiple servers.

### 3) Calling a tool

When a model requests a tool call:

- The chat service splits `client--name` back into `{ client, name }`
- It enforces the server’s **approval policy** (`always`, `once`, `never`)
- It calls the tool via `window.electron.mcp.callTool({ client, name, args })`

(see `src/intellichat/services/NextChatService.ts` and main IPC handlers in `src/main/main.ts`)

### 4) Cancellation

5ire supports cancelling an in-flight tool call using a request id:

- `window.electron.mcp.cancelToolCall(requestId)`

Main process uses an `AbortController` per tool call (see `src/main/mcp.ts`).

## Running the app and using MCP tools (dev)

### Prerequisites

- **Node.js** (see `DEVELOPMENT.md`)
- **Python** (only required for Python-based MCP servers)
- **uv** (required for `uvx`-based servers)

### Run the app

Use the project’s normal dev workflow:

```bash
npm install
npm run dev
```

### Add and activate a server

- Open **Tools** in the UI
- Install from **Market**, or **New Local/Remote**
- Toggle **Active** (or use the Activate action in the server detail)
- Go to chat, pick a model with tool support enabled, and use the tool

If a local server uses `npx` or `uvx`, ensure those are available on your PATH (and restart the app after installing them).

## File and code pointers

- **Main MCP client / lifecycle**: `src/main/mcp.ts`
- **IPC surface**: `src/main/main.ts` (handlers under `/** mcp */`)
- **Renderer store**: `src/stores/useMCPStore.ts`
- **Marketplace list fetch**: `src/stores/useMCPServerMarketStore.ts`
- **Install dialog & placeholder filling**: `src/renderer/pages/tool/InstallDialog.tsx`, `src/utils/mcp.ts`
- **Tool execution in chat loop**: `src/intellichat/services/NextChatService.ts`

