# Chat storage & search

This doc explains **how chats are persisted** and **how chat search works** (indexing + query semantics), based on the current code in this repo.

## High-level architecture

There are **two local databases** in play:

- **Legacy chat DB (SQLite, file-backed)**: stores **folders / chats / messages / bookmarks** and powers the current chat UI + chat search.
  - Implemented via `better-sqlite3` in `src/main/sqlite.ts`
  - Accessed from the renderer via `window.electron.db.*` (IPC bridge) defined in `src/main/preload.ts`

- **“Next” DB (PGlite + Drizzle, file-backed Postgres-like)**: used for the **knowledge/document system** (collections, documents, vector embeddings, semantic search). It also contains a `conversations`/`turns` schema, but the current chat UI/search paths are still using the legacy SQLite tables.
  - Implemented in `src/main/database/index.ts`
  - Schema in `src/main/database/schema/tables.ts`

## Where chats are stored (legacy SQLite)

### Database location

The legacy database file is created/opened at:

- **Path**: `app.getPath("userData")/5ire.db`
- **Code**: `src/main/sqlite.ts`

SQLite is configured with:

- **Foreign keys**: `PRAGMA foreign_keys = ON`
- **WAL** (write-ahead logging): `PRAGMA journal_mode = WAL`

### Tables (legacy chat data model)

The chat UX is backed by these tables (created if missing):

- **`folders`**: chat folders + defaults (provider/model/systemMessage/etc)
- **`chats`**: one row per chat/conversation
- **`messages`**: one row per message turn (prompt/reply), linked to `chats`
- **`bookmarks`**: bookmarked messages (by `msgId`)
- **`chat_knowledge_rels`**: links a chat to one or more knowledge collections

All are created in `src/main/sqlite.ts` (functions like `createTableChats()`, `createTableMessages()`, ...).

#### `chats` table

`chats` stores:

- **Identity**: `id` (text), `folderId`
- **Display**: `name`, `summary`
- **Model config snapshot**: `provider`, `model`, `systemMessage`, `temperature`, `maxTokens`, `maxCtxMessages`, `stream`
- **Extra state**: `context`, `prompt` (JSON string), `input` (draft input), `createdAt` (unix seconds)

Chat creation + updates are driven by the renderer store:

- `src/stores/useChatStore.ts` (`createChat`, `updateChat`, `fetchChats`, `getChat`)

#### `messages` table

`messages` stores:

- **Identity**: `id` (text), `chatId` (FK → `chats.id`)
- **Text content**: `prompt`, `reply`, `reasoning`
- **Usage**: `inputTokens`, `outputTokens`
- **Model**: `temperature`, `model`, `maxTokens`
- **UI state**: `memo`, `isActive` (streaming/in-progress flag)
- **Citations**: `citedFiles`, `citedChunks`
- **Time**: `createdAt` (unix seconds)

Important for search: `prompt` and `reply` columns are created as:

- `TEXT COLLATE NOCASE` (case-insensitive collation)

Code paths:

- Insert: `useChatStore.createMessage()` (`INSERT INTO messages (...) VALUES (...)`)
- Update: `useChatStore.updateMessage()`
- Query: `useChatStore.fetchMessages()`

## How the renderer talks to the DB (IPC bridge)

The renderer never opens SQLite directly. Instead it calls a small IPC API:

- `window.electron.db.all(sql, params)`
- `window.electron.db.get(sql, id)`
- `window.electron.db.run(sql, params)`
- `window.electron.db.transaction([{ sql, params }, ...])`

Defined in:

- `src/main/preload.ts` (exposes `window.electron.db.*`)
- `src/main/sqlite.ts` (handles `ipcMain.handle("db-all" | "db-get" | "db-run" | "db-transaction", ...)`)

This means **chat search is executed in the main process** (SQLite), with results returned to the renderer.

## How chat search works

There are two search experiences:

- **Global search** (“Search in all chats”)
- **In-chat search** (“Search in this conversation”)

Both are *string contains* queries using SQLite `LIKE` (not full-text search).

### Global search (“Search in all chats”)

Implemented in `src/renderer/components/SearchDialog.tsx`.

#### Query building

- The input string is split on spaces: `keywords = filter.split(' ')`
- For each word, the query adds a predicate:
  - `(prompt like ? OR reply like ?)`
- Predicates are combined with **AND** (all words must match somewhere):
  - `WHERE (word1 matches) AND (word2 matches) AND ...`
- Params are `%<word>%` for both prompt and reply
- Results are ordered by `messages.createdAt ASC`
- Hard capped at `LIMIT 10`

Equivalent SQL shape:

```sql
SELECT id, chatId, prompt, reply
FROM messages
WHERE (prompt LIKE ? OR reply LIKE ?)
  AND (prompt LIKE ? OR reply LIKE ?)
  -- ...
ORDER BY messages.createdAt ASC
LIMIT 10;
```

#### “Indexing” and performance characteristics

- There is **no FTS index** (no SQLite `fts5` virtual table).
- There are **no dedicated indexes** on `messages.prompt` or `messages.reply`.
- Because the pattern uses a **leading wildcard** (`%word%`), even if an index existed it generally wouldn’t be usable for fast prefix lookup.

In practice this is a **scan** over `messages` (bounded by `LIMIT 10`, but still requires scanning to find matches + to satisfy ordering).

#### Snippets and highlighting

After fetching up to 10 matching message rows, the UI:

- Extracts small “snippets” around each keyword.
- Wraps matched keyword text with `<mark>...</mark>` for highlighting.

This is done in JS (`extractMatchedSnippet`), not by SQLite.

### In-chat search (“Search in this conversation”)

The in-chat search input lives in `src/renderer/pages/chat/ChatSettingsDrawer.tsx`. It stores the current keyword in the zustand store keyed by `chatId`.

When a chat is displayed (`src/renderer/pages/chat/index.tsx`), message loading calls:

- `useChatStore.fetchMessages({ chatId, keyword })`

That function uses:

- Base filter: `WHERE messages.chatId = ?`
- Optional keyword filter:
  - `AND (messages.prompt LIKE ? COLLATE NOCASE OR messages.reply LIKE ? COLLATE NOCASE)`
- Ordering: `ORDER BY messages.createdAt ASC`
- Pagination params: `LIMIT ? OFFSET ?`

Equivalent SQL shape:

```sql
SELECT messages.*, bookmarks.id bookmarkId
FROM messages
LEFT JOIN bookmarks ON bookmarks.msgId = messages.id
WHERE messages.chatId = ?
  AND (messages.prompt LIKE ? COLLATE NOCASE OR messages.reply LIKE ? COLLATE NOCASE)
ORDER BY messages.createdAt ASC
LIMIT ? OFFSET ?;
```

#### Highlighting in-message

When messages are rendered (`src/renderer/pages/chat/Message.tsx`), the current in-chat keyword is used to:

- Wrap matches in `<mark>...</mark>` (see `utils/util.ts` `highlight()`)
- Render the final HTML with `dangerouslySetInnerHTML`

## How “jump to result” works

Global search results link into the chat route as:

- `/chats/<chatId>/<anchor>`

Where `<anchor>` is one of:

- `prompt-<messageId>`
- `reply-<messageId>`

Chat page code (`src/renderer/pages/chat/index.tsx`) calls `document.getElementById(anchor)?.scrollIntoView(...)` to scroll to that anchor.

Anchors are rendered inside each message component (`src/renderer/pages/chat/Message.tsx`) as `<a id="prompt-...">` and a reply anchor. (If you’re auditing this behavior, note that the reply anchor currently uses an `id` of `#reply-...`, which differs from the global-search route anchor format.)

## Summary: indexing & search today

- **Chat persistence**: legacy **SQLite (`5ire.db`)** tables `folders`, `chats`, `messages`, etc.
- **Global search**: SQL `LIKE` scans over `messages.prompt`/`messages.reply`, AND-ing all space-separated words, limited to 10 results, ordered by time.
- **In-chat search**: SQL `LIKE` scan restricted to `messages.chatId`, ordered by time with limit/offset, then UI highlights matches.
- **Indexes**: effectively **no search index** (no FTS); only primary keys / unique constraints / foreign keys, plus `NOCASE` collation for case-insensitive comparisons.

## Related: semantic “knowledge” search (separate from chat search)

The newer PGlite/Drizzle database (`src/main/database/index.ts`) implements semantic search for knowledge documents by storing vector embeddings in:

- `document_chunks.embedding` (1024-d vector)

and defining an **HNSW vector index**:

- `index().using("hnsw", table.embedding.op("vector_cosine_ops"))`

Search is done via cosine distance ordering in `src/main/services/document-manager.ts` (`queryChunks()`), and is not used for chat message search today.

