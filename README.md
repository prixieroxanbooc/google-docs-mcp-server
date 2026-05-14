# Google Docs MCP Server

A Model Context Protocol (MCP) server that lets AI assistants create, read, edit, and manage Google Docs and Drive files on behalf of authenticated users, deployed on Google Cloud Run.

## What is MCP?

[Model Context Protocol (MCP)](https://modelcontextprotocol.io/) is an open standard that allows AI assistants (Claude, ChatGPT, Gemini, etc.) to interact with external tools and data sources through a unified interface. Instead of building custom integrations for every AI client, you expose tools via an MCP server and any compatible client can use them.

## What This Server Does

This server wraps the Google Docs API and Google Drive API behind MCP, enabling any MCP-compatible AI client to manage a user's Google documents and files. Each user authenticates with their own Google account via OAuth 2.0, so all actions happen in their own Drive -- not a shared admin account.

The server supports two MCP transports:
- **Streamable HTTP** (`/mcp`) -- used by Claude, ChatGPT, Onyx, and most modern clients
- **SSE** (`/sse`) -- fallback for older clients

## Features / MCP Tools

### Google Docs (with Markdown support)

| Tool | Description |
|------|-------------|
| `create_document` | Create a new Google Doc, optionally with Markdown content |
| `read_document` | Read a Google Doc as plain text |
| `update_document` | Replace the entire body of a Google Doc (Markdown supported) |
| `append_text` | Append text to the end of a Google Doc |
| `delete_document` | Move a Google Doc to trash |
| `list_documents` | List recent Google Docs (scoped: mine / sharedWithMe / all) |
| `search_documents` | Full-text search across Google Docs |

### Google Drive (general file operations)

| Tool | Description |
|------|-------------|
| `create_file` | Create or upload any file (Docs, Sheets, folders, arbitrary content) |
| `copy_file` | Duplicate any Drive file |
| `move_file` | Move or rename a file/folder (works across shared drives) |
| `download_file_content` | Download a file as base64 |
| `read_file_content` | Read a file as text (Docs, Sheets, Slides) |
| `get_file_metadata` | Get file metadata (size, dates, parents, owners) |
| `get_file_permissions` | List permissions on a file |
| `list_recent_files` | List recent files of any type (scoped: mine / sharedWithMe / all / drive) |
| `search_files` | Search Drive with query syntax (scoped: user / allDrives / drive) |
| `list_shared_drives` | List shared drives the user has access to |

All list and search tools support a `scope` parameter for accessing shared drives.

## Tech Stack

- **Runtime:** Node.js 20
- **Framework:** Express
- **Protocol:** MCP SDK (`@modelcontextprotocol/sdk`)
- **Google APIs:** googleapis (Docs v1, Drive v3)
- **Database:** Google Cloud Firestore (per-user OAuth token storage)
- **Containerization:** Docker
- **Hosting:** Google Cloud Run

## Architecture

```mermaid
graph LR
    A[AI Client<br/>Claude / ChatGPT / Gemini / Onyx] -->|HTTP + x-api-key| B[Cloud Run<br/>Google Docs MCP Server]
    B -->|OAuth tokens| C[Firestore<br/>gdocs_users collection]
    B -->|User's credentials| D[Google Docs API]
    B -->|User's credentials| E[Google Drive API]
```

**Per-user OAuth flow:**

1. User visits the `/auth` page and enters their email
2. Redirected to Google OAuth consent screen
3. On callback, the server verifies the Google account email matches the claimed email
4. Refresh token is stored in Firestore, keyed by email
5. MCP clients send `x-api-key: user@gmail.com` with each request
6. Server looks up the user's token and calls Google APIs as that user

## Prerequisites

- Node.js 20+
- A Google Cloud Platform project with billing enabled
- Google Docs API and Google Drive API enabled
- An OAuth 2.0 Web Application client (created in GCP Console)
- Google Cloud Firestore database (created in the same project)

## Local Setup

1. **Clone the repository:**
   ```bash
   git clone https://github.com/your-username/google-docs-mcp-server.git
   cd google-docs-mcp-server/gdocs-mcp
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Configure environment variables:**
   ```bash
   cp ../.env.example .env
   # Edit .env with your values
   ```

4. **Start the server:**
   ```bash
   npm start
   ```

5. **Authenticate:** Open `http://localhost:8080/auth` in your browser to connect your Google account.

## Environment Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `GOOGLE_CLIENT_ID` | OAuth 2.0 Web Application client ID | Yes |
| `GOOGLE_CLIENT_SECRET` | OAuth 2.0 Web Application client secret | Yes |
| `GCP_PROJECT_ID` | Google Cloud project ID (for Firestore) | Yes |
| `SERVICE_URL` | Public URL of the deployed service | Yes |
| `ADMIN_KEY` | Secret key for the `/admin/users` endpoint | Yes |
| `PORT` | Server port (default: `8080`) | No |

## Cloud Run Deployment

1. **Copy and fill in the deploy script:**
   ```bash
   cp gdocs-mcp/cloudshell-deploy.template.sh gdocs-mcp/cloudshell-deploy.sh
   ```
   Edit `cloudshell-deploy.sh` and replace all `__PLACEHOLDER__` values with your credentials.

2. **Deploy via Google Cloud Shell:**
   Open [Google Cloud Shell](https://console.cloud.google.com), paste the contents of `cloudshell-deploy.sh`, and run it. The first deploy takes 2-3 minutes.

3. **Add the redirect URI:**
   In GCP Console > APIs & Services > Credentials, edit your OAuth client and add:
   ```
   https://your-service-url.a.run.app/auth/callback
   ```

4. **Update SERVICE_URL and redeploy:**
   After the first deploy, copy the Cloud Run URL, update `SERVICE_URL` in the deploy script, and re-deploy.

5. **Publish the OAuth consent screen:**
   Go to APIs & Services > OAuth consent screen > Audience > Publish App.

See [docs/SETUP.md](docs/SETUP.md) for a detailed step-by-step walkthrough.

## Client Configuration

### Claude / Claude Code

```json
{
  "mcpServers": {
    "google-drive-docs": {
      "type": "http",
      "url": "https://your-service-url.a.run.app/mcp",
      "headers": { "x-api-key": "your-email@gmail.com" }
    }
  }
}
```

### ChatGPT

- URL: `https://your-service-url.a.run.app/mcp`
- Authentication: Custom header `x-api-key: your-email@gmail.com`

### Gemini CLI

```json
{
  "mcpServers": {
    "google-drive-docs": {
      "httpUrl": "https://your-service-url.a.run.app/mcp",
      "headers": { "x-api-key": "your-email@gmail.com" }
    }
  }
}
```

See [docs/CLIENT_CONFIG.md](docs/CLIENT_CONFIG.md) for full configuration details including SSE fallback and Onyx setup.

## Usage Example

Once authenticated, ask your AI assistant:

> "Create a Google Doc called 'Meeting Notes' with a summary of today's discussion."

The AI will call the `create_document` tool with Markdown content, and the server will create a formatted Google Doc in your Drive.

> "List my 5 most recent Google Docs."

The AI will call `list_documents` and return the results.

## Troubleshooting

See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) for common issues. Quick reference:

- **"Not authenticated"** -- User needs to visit `/auth` and connect their Google account
- **`redirect_uri_mismatch`** -- Add your Cloud Run URL + `/auth/callback` to the OAuth client's redirect URIs
- **"Email Mismatch"** -- The Google account used during OAuth doesn't match the email in `x-api-key`
- **Cold start delays** -- Set Cloud Run min instances to 1 to eliminate cold starts

## License

[MIT](LICENSE)
