# Knowledge Base (Local RAG) — Implementation Guide

This document explains how **Knowledge** (local document ingestion + embeddings + retrieval) is implemented in 5ire: what libraries/DBs are involved, how data is added and processed, and how results are retrieved and injected into chat.

> Scope note: the app currently runs with **two persistence stacks**:
>
> - A **legacy SQLite** database (`better-sqlite3`, `5ire.db`) still stores chats/messages/bookmarks and some older knowledge metadata tables.
> - A newer **PGlite (embedded Postgres)** database (`@electric-sql/pglite`) with **pgvector** stores the current knowledge base tables and powers semantic search.
>
> Knowledge *retrieval for chat* uses the **new** PGlite knowledge DB, but the retrieved citations are persisted into the **legacy** message records.

---

## Key modules at a glance

### Main-process services (source of truth)

- **Database (new)**: `src/main/database/index.ts`
  - PGlite + Drizzle ORM + pgvector + live queries.
- **DocumentManager**: `src/main/services/document-manager.ts`
  - CRUD for collections/documents + retrieval (`queryChunks()`).
- **DocumentEmbedder**: `src/main/services/document-embedder.ts`
  - Background worker that turns “pending” documents into embedded chunks.
- **DocumentExtractor**: `src/main/services/document-extractor.ts`
  - Loads a local file, extracts text (PDF/Office), and chunks it.
- **Embedder**: `src/main/services/embedder.ts`
  - Local embedding model manager (download/init/embed).
- **LegacyDataMigrator**: `src/main/services/legacy-data-migrator.ts`
  - Migrates old knowledge data (SQLite + LanceDB) into the new DB and persists transitional state.

### Renderer/UI entrypoints (user flows)

- **Knowledge collections UI**: `src/renderer/pages/knowledge/*`
- **Knowledge files UI**: `src/renderer/pages/knowledge-files/*`
- **Attach knowledge to chat** (dialog + multi-select): `src/renderer/pages/chat/Editor/Toolbar/KnowledgeCtrl.tsx`
- **Chat prompt augmentation** (RAG injection): `src/renderer/pages/chat/index.tsx`

### IPC / bridge layer

- `src/main/preload.ts` exposes:
  - `window.bridge.documentManager.*`
  - `window.bridge.documentEmbedder.*`
  - `window.bridge.embedder.*`
- Bridges:
  - `src/main/bridge/document-manager-bridge.ts`
  - `src/main/bridge/document-embedder-bridge.ts`
  - `src/main/bridge/embedder-bridge.ts`

---

## Libraries & tooling used (knowledge-specific)

### Storage + ORM + vector search (current)

- **PGlite**: `@electric-sql/pglite`
  - Embedded Postgres-compatible DB stored on disk (NodeFS-backed).
- **Drizzle ORM**: `drizzle-orm` + `drizzle-orm/pglite`
  - Schema and query builder.
- **pgvector extension**:
  - Enabled at runtime: `CREATE EXTENSION IF NOT EXISTS vector;` (see `src/main/database/index.ts`)
  - Vector column type in schema: `vector({ dimensions: 1024 })` (see `src/main/database/schema/tables.ts`)
  - HNSW index for cosine similarity: `USING hnsw ("embedding" vector_cosine_ops)`
- **PGlite Live Queries**: `@electric-sql/pglite/live`
  - Used for reactive UI lists (collections/documents) and for triggering embedding work.

### Embeddings (local, current)

- **Transformers.js**: `@xenova/transformers`
  - Uses `pipeline("feature-extraction", "Xenova/bge-m3")`
  - Configured for **local-only** model loading (remote disabled).
- **Embedding model**: `Xenova/bge-m3`
  - Downloaded from HuggingFace as a fixed set of files (see `src/main/constants.ts`).

### Document parsing / extraction (current embed pipeline)

- **file type detection**: `file-type`
- **PDF text extraction**: `pdf-parse`
- **Office formats** (docx/xlsx/pptx/odt/ods/odp): `officeparser`
- **Chunking**: a regex-based “smart chunk” splitter (`smartChunk()` in `src/main/util.ts`)

### Legacy knowledge stack (migrated from)

- **SQLite**: `better-sqlite3` (`src/main/sqlite.ts`)
  - Legacy tables: `knowledge_collections`, `knowledge_files`, `chat_knowledge_rels`
- **LanceDB**: `@lancedb/lancedb`
  - Legacy vector store table: `"knowledge"` (migrated in `LegacyDataMigrator`)

---

## Data model (current knowledge DB)

Schema lives in `src/main/database/schema/tables.ts`, migrated via Drizzle SQL files under `drizzle/migrations/`.

### Tables

- **`collections`**
  - “Knowledge collections” created by the user.
- **`documents`**
  - One record per imported document.
  - Key fields: `url`, `name`, `status` (`pending|processing|completed|failed`), `mimetype`, `size`, `error`.
- **`document_chunks`**
  - Text chunks extracted from documents + their embedding vectors.
  - Key fields: `text`, `index` (chunk order in the document), `embedding` (`vector(1024)`), `documentId`.
  - HNSW index: cosine similarity on `embedding`.
- **`conversation_collections`**
  - A relationship table exists in schema, but **is not currently used** by the association logic (see “Chat associations” below).

### Vector index details

In `drizzle/migrations/0000_fast_nightmare.sql` the vector index is created as:

- `CREATE INDEX "document_chunks_embedding_index" ON "document_chunks" USING hnsw ("embedding" vector_cosine_ops);`

This is what makes `ORDER BY cosineDistance(...)` queries fast enough for local semantic retrieval.

---

## Where data is stored on disk

All paths are derived from Electron `app.getPath("userData")` and initialized in `src/main/main.ts` (Environment singleton).

### New knowledge DB (PGlite)

- **DB data folder**: `Environment.databaseDataFolder` → `${userData}/Database`
- **Migrations folder**: `Environment.databaseMigrationsFolder` → packaged `./migrations` in the main build output

### Embedding model files

- **Models folder**: `Environment.embedderModelsFolder` → `${userData}/Embedding/Models`
- **Cache folder**: `Environment.embedderCacheFolder` → `${userData}/Embedding/Cache`

### Transitional persisted state

Some “not-yet-migrated-to-new-DB” state is stored via `Stateful.Persistable` (Electron Store with msgpack) under:

- `Environment.storiesFolder` → `${userData}/Stories`

This includes the persisted `LegacyDataMigrator` state (e.g. chat ↔ collection associations).

---

## Adding data (ingestion) — user flow

### 1) Create a collection

UI calls:

- `window.bridge.documentManager.createCollection({ name, description })`

Implementation:

- `DocumentManager.createCollection()` inserts into `collections` (Drizzle transaction).

UI list updates:

- `useLiveCollections()` subscribes to `documentManager.liveCollections()` which uses PGlite live query subscriptions.

### 2) Import documents into a collection

UI flow (Knowledge Files page):

- `src/renderer/pages/knowledge-files/index.tsx`:
  - User clicks **Import**.
  - Electron main process opens file picker (`ipcMain.handle("select-knowledge-files")` in `src/main/main.ts`).
  - Selected files are converted to `file://` URLs.
  - Calls `window.bridge.documentManager.importDocuments({ collection: id, urls })`.

Server-side rules enforced by `DocumentManager.importDocuments()`:

- Must provide at least one URL.
- URL protocol must be in `SUPPORTED_DOCUMENT_URL_SCHEMAS` (currently **only `file://`**; see `src/main/constants.ts`).
- Collection must exist.
- No duplicates per collection (`uniqueIndex(collection_id, url)`).

Result:

- Inserts `documents` rows with status **`pending`**.

---

## Processing pipeline (embedding)

The embed pipeline is implemented as a background service in the main process:

- `src/main/services/document-embedder.ts` (`DocumentEmbedder`)

### “Pending → Completed” lifecycle

1. **Lock a pending document**
   - Within a mutex + DB transaction:
     - Select the oldest `documents.status = "pending"`.
     - Set it to `"processing"`.
     - Delete any existing `document_chunks` for that document (rebuild-on-reprocess behavior).

2. **Extract text chunks** (`status: extracting`)
   - `DocumentExtractor.extract(url)`:
     - Only supports `file://` URLs right now.
     - Loads the file, checks size (`MAX_DOCUMENT_SIZE` = 10MB), detects MIME type.
     - Parses text:
       - PDF → `pdf-parse`
       - Office → `officeparser`
     - Splits into chunk strings via `smartChunk()`.

3. **Embed each chunk** (`status: embedding`)
   - Calls `Embedder.embed([text])` per chunk (one at a time).
   - Embedding config:
     - pooling: `"mean"`
     - normalize: `true`
     - vector dims: 1024 (matches schema)
   - Writes `{text, vector}` newline JSON records into a temp file to avoid keeping everything in memory.

4. **Persist chunks** (`status: saving`)
   - Reads the temp file line-by-line, batches inserts (10 at a time) into `document_chunks`.
   - Updates progress.

5. **Finalize**
   - Updates `documents` to:
     - `status: "completed"`
     - `mimetype`, `size`
   - On error:
     - `status: "failed"`
     - `error: <message>`
     - Emits `document-embed-failed` event.

### How embedding work is triggered

`DocumentEmbedder.init()` sets up two triggers:

- **DB live changes** subscription: watches non-completed documents; on INSERT, it starts pulling work.
- **Embedder readiness** subscription: if the model becomes ready, it starts pulling work.

### Concurrency / throughput

- `DocumentEmbedder` currently runs with `#workers = 1` (single concurrent document).
- It yields small sleeps (`10ms`/`20ms`) between chunk operations to reduce UI starvation / CPU spikes.

---

## The embedding model (download + init)

Implemented in `src/main/services/embedder.ts` (`Embedder`).

### Model name + files

Defined in `src/main/constants.ts`:

- `DOCUMENT_EMBEDDING_MODEL_NAME = "Xenova/bge-m3"`
- Required files:
  - `config.json`
  - `tokenizer_config.json`
  - `tokenizer.json`
  - `onnx/model_quantized.onnx`

### Local-only loading

During initialization:

- `env.allowRemoteModels = false`
- `env.allowLocalModels = true`
- `env.localModelPath = Environment.embedderModelsFolder`

If any required file is missing:

- status becomes `unavailable` with reason:
  - `"model-missing"` or `"model-partially-missing"`

### Download path

Download is explicit (settings-driven):

- `Embedder.downloadModel()` downloads the required files via `Downloader`, then places them under:
  - `${userData}/Embedding/Models/Xenova/bge-m3/...`

---

## Retrieving data (semantic search)

Retrieval is implemented in:

- `src/main/services/document-manager.ts` → `DocumentManager.queryChunks()`

### Query behavior

Input:

- `text`: the user query (or prompt) to embed and search with
- Optional filters:
  - `collections: string[]`
  - `documents: string[]`
- `limit`:
  - default 10, clamped to `[1, 100]`

Steps:

1. Embed the query text via `Embedder.embed([text])`.
2. If `collections` provided:
   - Expand to `documents` by selecting **completed** docs in those collections.
3. Select from `document_chunks` joined with `documents`, filtered to selected document IDs.
4. Order by cosine distance:
   - `orderBy(cosineDistance(document_chunks.embedding, vector))`
5. Return rows:
   - `chunk.id`, `chunk.text`, `document.url`, `document.name`, `distance`

---

## Chat integration (how knowledge is used in answers)

### 1) Selecting collections per chat

UI:

- `src/renderer/pages/chat/Editor/Toolbar/KnowledgeCtrl.tsx`
  - Lets user multi-select knowledge collections.
  - Calls:
    - `window.bridge.documentManager.associateCollection({ type: "conversation", id: collectionId, target: chatId })`
    - `window.bridge.documentManager.disassociateCollection(...)`
    - `window.bridge.documentManager.listAssociatedCollections(...)`

Implementation detail (important):

- In `DocumentManager.associateCollection()` the “real” DB relationship insert is currently commented out.
- Instead, associations are written into **`LegacyDataMigrator.state.transitional.chatCollections`**, persisted under `${userData}/Stories` via `Stateful.Persistable`.

So today, chat↔collection associations are **not stored in the new PGlite DB**, but in a persisted local store.

### 2) Injecting retrieved chunks into the prompt

In `src/renderer/pages/chat/index.tsx`, when submitting a message:

1. Fetch associated collections for the chat:
   - `listAssociatedCollections({ type: "conversation", target: chatId })`
2. If any are selected:
   - Retrieve top chunks:
     - `queryChunks({ text: promptOrDescription, collections: [...], limit: 6 })`
3. Build a **composed user prompt**:
   - Adds a `# Context #` block containing a JSON array of:
     - `{ seqNo, file, id, content }`
   - Adds explicit citation formatting rules:
     - `[(<seqNo>)](citation#<id> '<file>')`
   - Then appends `# Objective #` with the original user prompt.

### 3) Capturing citations used by the model

After the model responds:

- `extractCitationIds()` (`src/utils/util.ts`) regex-parses `citation#<id>` links.
- The app filters retrieved chunks down to those actually cited.
- It persists into the message record:
  - `citedFiles`: list of filenames
  - `citedChunks`: `[{ seqNo, content, id }]`

UI rendering:

- `src/renderer/pages/chat/Message.tsx` intercepts clicks on citation links and shows the cited chunk content in a dialog (`CitationDialog`).

---

## Live updates in the Knowledge UI

The Knowledge UI uses live streams (PGlite live queries) for responsive updates:

- Collections list: `DocumentManager.liveCollections()`
- Documents list: `DocumentManager.liveDocuments(collectionId)`

The embedding progress indicator (spinner + percent) is powered by:

- `DocumentEmbedderBridge.createStateStream()`
- `useDocumentEmbedder()` hook in the renderer (`src/renderer/next/hooks/remote/use-document-embedder.ts`)

---

## Legacy knowledge: what existed before (and what’s migrated)

Older versions stored knowledge in:

- **SQLite (`5ire.db`)**
  - `knowledge_collections`, `knowledge_files`, `chat_knowledge_rels`
- **LanceDB (`lancedb.db`)**
  - A table named `"knowledge"` containing vectors and content.

Migration is performed at startup:

- `src/main/main.ts`:
  - Initializes legacy SQLite (`initLegacyDatabase()`).
  - Initializes new PGlite DB and runs Drizzle migrations.
  - Runs `LegacyDataMigrator.migrate(legacySqliteDB)`.

What gets migrated:

- Collections → new `collections` (with `legacyId`)
- Files → new `documents` (status forced to `completed` with a placeholder `url` if original path is unknown)
- Vectors/content → new `document_chunks` (with `legacyId`)
- Chat↔collection mapping → persisted into `LegacyDataMigrator.transitional.chatCollections`

---

## Practical constraints & gotchas (as implemented)

- **Protocol support**:
  - Knowledge ingestion + embedding currently accepts **only `file://` URLs** (`SUPPORTED_DOCUMENT_URL_SCHEMAS`).
- **Size limit**:
  - Hard limit is **10MB per document** (`MAX_DOCUMENT_SIZE`).
- **File type detection vs “txt/csv” expectations**:
  - The file picker allows `txt/csv/md`, but `DocumentExtractor` relies on `file-type` detection and currently throws if it can’t detect a type.
  - There is a separate newer loader system (`src/main/next/document-loader/DocumentLoader.ts`) that has stronger “plain text fallback” logic, but the embed pipeline currently uses `DocumentExtractor`, not `DocumentLoader`.
- **Chat↔collection associations**:
  - Associations are stored in a persisted “stories” file, not in the DB relationship table yet.
- **Two DBs in play**:
  - Debugging issues often requires remembering which side owns the data:
    - Knowledge vectors: new PGlite DB
    - Chat message persistence: legacy SQLite DB

---

## Extending or modifying the knowledge system

### Add support for additional URL protocols (e.g. http/https)

- Update allowlist: `src/main/constants.ts` → `SUPPORTED_DOCUMENT_URL_SCHEMAS`
- Update extraction: `src/main/services/document-extractor.ts`
  - Implement fetch + size limits + MIME detection (or route through `DocumentLoader.loadFromURI()`).

### Add/adjust chunking strategy

- Chunking is currently purely regex-based (`smartChunk()` in `src/main/util.ts`).
- If you need token-aware chunking:
  - Replace or augment `smartChunk()` and keep `document_chunks.index` stable and deterministic.

### Change embedding model

- Update:
  - `DOCUMENT_EMBEDDING_MODEL_NAME` and `DOCUMENT_EMBEDDING_MODEL_FILES` in `src/main/constants.ts`
- Ensure:
  - Output vector dimension matches the DB schema (`document_chunks.embedding vector(<dims>)`).
  - If dims change, you must update schema + migrations and rebuild the index.

---

## Quick “trace this in code” checklist

- **Import**
  - UI: `src/renderer/pages/knowledge-files/index.tsx`
  - Backend: `DocumentManager.importDocuments()`
- **Embedding**
  - Worker: `DocumentEmbedder.init()` + `DocumentEmbedder.#process()`
  - Extract: `DocumentExtractor.extract()` + `smartChunk()`
  - Embed: `Embedder.embed()`
- **Retrieval**
  - `DocumentManager.queryChunks()`
- **Chat injection + citations**
  - `src/renderer/pages/chat/index.tsx` (prompt augmentation)
  - `src/utils/util.ts` (`extractCitationIds`)
  - `src/renderer/pages/chat/Message.tsx` (citation click handling)

