# Setup & Deployment Guide

End-to-end instructions for building and deploying the Google Drive + Docs MCP server from scratch.

## Prerequisites

- A Google Cloud Platform account with billing enabled
- A GCP project (this guide uses `your-gcp-project-id` as an example — replace with your own)
- Access to the [Google Cloud Console](https://console.cloud.google.com)

---

## 1. Create the GCP project

If you don't have a project yet:

1. Go to [console.cloud.google.com](https://console.cloud.google.com)
2. Click the project dropdown → **New Project**
3. Name it (e.g. `your-gcp-project-id`)
4. Enable billing for the project

---

## 2. Create the OAuth Web Application client

This is the OAuth client your users will authorize against.

1. Go to **APIs & Services → Credentials** in the GCP Console
2. Click **Create Credentials → OAuth client ID**
3. If prompted, configure the **OAuth consent screen** first:
   - User type: **External**
   - App name: e.g. "Google Docs MCP"
   - Support email: your email
   - Scopes: add `auth/documents` and `auth/drive`
   - Test users: add yourself for now
4. Back at OAuth client creation:
   - Application type: **Web application**
   - Name: e.g. "Docs MCP Web Client"
   - Authorized redirect URIs: **leave empty for now** — you'll add the real one after deploying (Step 5)
5. Click Create. **Save the Client ID and Client Secret** — you'll paste them into the deploy script.

> **Why Web app, not Desktop?** The MCP server needs a public HTTPS callback URL (the Cloud Run URL), which Web app clients support.

---

## 3. Generate an admin key

This protects the `/admin/users` endpoint. Generate a random hex string:

```bash
openssl rand -hex 24
```

Save this value — you'll paste it into the deploy script.

---

## 4. Prepare the deploy script

1. Copy the template:
   ```bash
   cp gdocs-mcp/cloudshell-deploy.template.sh gdocs-mcp/cloudshell-deploy.sh
   ```
2. Open `gdocs-mcp/cloudshell-deploy.sh` and replace the placeholders at the top:
   ```bash
   PROJECT_ID="__YOUR_GCP_PROJECT_ID__"            # e.g. your-gcp-project-id
   SERVICE_URL="__YOUR_CLOUD_RUN_URL__"            # leave as placeholder for first deploy
   GOOGLE_CLIENT_ID="__YOUR_OAUTH_CLIENT_ID__"     # from Step 2
   GOOGLE_CLIENT_SECRET="__YOUR_OAUTH_CLIENT_SECRET__"
   ADMIN_KEY="__GENERATE_RANDOM_HEX_KEY__"         # from Step 3
   ```
3. Replace the same `SERVICE_URL` placeholder inside the embedded `server.js` heredoc (search for `SERVICE_URL = '__YOUR_CLOUD_RUN_URL__'`).

> **First-deploy chicken-and-egg:** You don't know the Cloud Run URL until after the first deploy. So:
> - Set `SERVICE_URL` to a placeholder like `https://example.com` for the first run
> - After the first deploy, copy the real URL Cloud Run prints, paste it into the script, and re-deploy

---

## 5. First deploy (via Google Cloud Shell)

1. Open [Google Cloud Shell](https://console.cloud.google.com) (terminal icon in top-right)
2. Paste the entire contents of `gdocs-mcp/cloudshell-deploy.sh` into the shell
3. Press Enter and wait for the deploy to finish
4. Cloud Shell will print the service URL, e.g. `https://google-docs-mcp-xxxxx-as.a.run.app`

---

## 6. Add the redirect URI to your OAuth client

1. Back in **APIs & Services → Credentials**, edit your Web app OAuth client
2. Under **Authorized redirect URIs**, add:
   ```
   https://<your-cloud-run-url>/auth/callback
   ```
3. Save

---

## 7. Update the deploy script with the real Cloud Run URL

1. Edit `gdocs-mcp/cloudshell-deploy.sh` and replace the `SERVICE_URL` placeholders with the real URL (in two places: top variables AND inside the server.js heredoc)
2. Paste the script into Cloud Shell again to re-deploy with the corrected URL

---

## 8. Publish the OAuth consent screen

While the app is in **Testing** mode, only listed test users can authenticate.

1. Go to **APIs & Services → OAuth consent screen → Audience**
2. Click **Publish App**
3. (Optional) Submit for verification if you'll use sensitive scopes for many users — for internal/team use, the unverified warning is acceptable

---

## 9. Authenticate each user (one-time per user)

Each end-user (including yourself) opens this URL in their browser:

```
https://<your-cloud-run-url>/auth/start?userToken=their-email@gmail.com
```

They authorize Google access, and the server stores their refresh token in Firestore. The success page will show their API key (their email).

---

## 10. Configure your MCP client

### Onyx

1. Add a new MCP server with URL: `https://<your-cloud-run-url>/mcp`
2. Authentication Method: **API Key**
3. Choose **Individual Key (Per User)**
4. Header Name: `x-api-key`
5. Header Value: `{api_key}`
6. Each user enters their email as their API key

### Claude / ChatGPT / Gemini

Configure as an HTTP MCP server:
- URL: `https://<your-cloud-run-url>/mcp`
- Header: `x-api-key: <your-email>`

---

## Verify

- Health check: `https://<your-cloud-run-url>/health` should return `{ "status": "ok", "version": "3.0.0" }`
- Admin user list: `curl -H "x-admin-key: <your-admin-key>" https://<your-cloud-run-url>/admin/users`
- In your MCP client, ask the AI to list your recent Drive files

---

## Update / redeploy

After editing `server.js` or `markdown-to-docs.js`:

1. Copy the updated code into the heredoc sections of `cloudshell-deploy.sh`
2. Paste the script into Cloud Shell again — it will rebuild and redeploy

The script is idempotent — running it multiple times is safe.
