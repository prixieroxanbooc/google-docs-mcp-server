# Client Configuration

How to connect each MCP client to your deployed server.

Replace `<SERVICE_URL>` with your Cloud Run URL (e.g. `https://google-docs-mcp-xxxxx-as.a.run.app`).
Replace `<USER_EMAIL>` with the email the user authenticated with via `/auth/start`.

## Onyx

**Recommended: Individual Key (Per User)**

| Field | Value |
|-------|-------|
| MCP URL | `<SERVICE_URL>/mcp` |
| Authentication Method | API Key |
| Tab | Individual Key (Per User) |
| Header Name | `x-api-key` |
| Header Value | `{api_key}` |
| Api Key (per user) | `<USER_EMAIL>` |

Each user enters their own email as their API key.

## Claude (claude.ai custom connectors / Claude Code)

```json
{
  "mcpServers": {
    "google-drive-docs": {
      "type": "http",
      "url": "<SERVICE_URL>/mcp",
      "headers": {
        "x-api-key": "<USER_EMAIL>"
      }
    }
  }
}
```

## ChatGPT (custom GPTs / connectors)

- URL: `<SERVICE_URL>/mcp`
- Authentication: Custom header
- Header: `x-api-key: <USER_EMAIL>`

## Gemini CLI

```json
{
  "mcpServers": {
    "google-drive-docs": {
      "httpUrl": "<SERVICE_URL>/mcp",
      "headers": {
        "x-api-key": "<USER_EMAIL>"
      }
    }
  }
}
```

## SSE fallback

If a client doesn't support Streamable HTTP transport, use the SSE endpoint:
- SSE URL: `<SERVICE_URL>/sse?apiKey=<USER_EMAIL>`
- Messages POST URL: `<SERVICE_URL>/messages`
