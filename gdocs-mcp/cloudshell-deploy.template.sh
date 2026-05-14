#!/bin/bash
# Paste this entire script into Google Cloud Shell
# Go to: https://console.cloud.google.com → activate Cloud Shell
set -e

PROJECT_ID="__YOUR_GCP_PROJECT_ID__"
SERVICE="google-docs-mcp"
REGION="asia-southeast1"
SERVICE_URL="__YOUR_CLOUD_RUN_URL__"
GOOGLE_CLIENT_ID="__YOUR_OAUTH_CLIENT_ID__"
GOOGLE_CLIENT_SECRET="__YOUR_OAUTH_CLIENT_SECRET__"
ADMIN_KEY="__GENERATE_RANDOM_HEX_KEY__"

echo "==> Setting up project..."
gcloud config set project "$PROJECT_ID"

echo "==> Enabling APIs..."
gcloud services enable run.googleapis.com cloudbuild.googleapis.com firestore.googleapis.com

echo "==> Creating Firestore database..."
gcloud firestore databases create --location=asia-southeast1 --project="$PROJECT_ID" 2>/dev/null || echo "Firestore already exists."

echo "==> Granting Firestore access to Cloud Run service account..."
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format="value(projectNumber)")
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
  --role="roles/datastore.user" --quiet

echo "==> Creating source files..."
mkdir -p /tmp/gdocs-mcp && cd /tmp/gdocs-mcp

cat > package.json << 'EOF'
{
  "name": "google-docs-mcp",
  "version": "2.0.0",
  "type": "module",
  "scripts": { "start": "node server.js" },
  "dependencies": {
    "@google-cloud/firestore": "^7.9.0",
    "@modelcontextprotocol/sdk": "^1.12.0",
    "express": "^4.19.0",
    "googleapis": "^140.0.0",
    "zod": "^3.23.0"
  }
}
EOF

cat > Dockerfile << 'EOF'
FROM node:20-slim
WORKDIR /app
COPY package.json .
RUN npm install --production
COPY server.js markdown-to-docs.js ./
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
EOF

cat > markdown-to-docs.js << 'MDEOF'
function parseInline(text) {
  const segments = [];
  let remaining = text;
  while (remaining.length > 0) {
    const bi = remaining.match(/^\*\*\*([\s\S]*?)\*\*\*/);
    if (bi) { segments.push({ text: bi[1], bold: true, italic: true }); remaining = remaining.slice(bi[0].length); continue; }
    const b = remaining.match(/^\*\*([\s\S]*?)\*\*/);
    if (b) { segments.push({ text: b[1], bold: true, italic: false }); remaining = remaining.slice(b[0].length); continue; }
    const i = remaining.match(/^\*([\s\S]*?)\*/);
    if (i) { segments.push({ text: i[1], bold: false, italic: true }); remaining = remaining.slice(i[0].length); continue; }
    const next = remaining.search(/\*\*\*|\*\*|\*/);
    if (next === -1) { segments.push({ text: remaining, bold: false, italic: false }); break; }
    if (next > 0) { segments.push({ text: remaining.slice(0, next), bold: false, italic: false }); }
    remaining = remaining.slice(next);
  }
  return segments.filter(s => s.text.length > 0);
}
export function markdownToDocsRequests(markdown, startIndex = 1) {
  const requests = [];
  let idx = startIndex;
  for (const line of markdown.split('\n')) {
    let namedStyle = null, bulletPreset = null, lineText = line;
    const h1 = line.match(/^# (.+)/);
    const h2 = line.match(/^## (.+)/);
    const h3 = line.match(/^### (.+)/);
    const ul = line.match(/^[\-\*] (.+)/);
    const ol = line.match(/^\d+\. (.+)/);
    if (h1)      { namedStyle = 'HEADING_1'; lineText = h1[1]; }
    else if (h2) { namedStyle = 'HEADING_2'; lineText = h2[1]; }
    else if (h3) { namedStyle = 'HEADING_3'; lineText = h3[1]; }
    else if (ul) { bulletPreset = 'BULLET_DISC_CIRCLE_SQUARE'; lineText = ul[1]; }
    else if (ol) { bulletPreset = 'NUMBERED_DECIMAL_ALPHA_ROMAN'; lineText = ol[1]; }
    const segments = parseInline(lineText);
    const fullText = segments.map(s => s.text).join('') + '\n';
    const lineEnd = idx + fullText.length;
    requests.push({ insertText: { location: { index: idx }, text: fullText } });
    if (namedStyle) requests.push({ updateParagraphStyle: { range: { startIndex: idx, endIndex: lineEnd }, paragraphStyle: { namedStyleType: namedStyle }, fields: 'namedStyleType' } });
    if (bulletPreset) requests.push({ createParagraphBullets: { range: { startIndex: idx, endIndex: lineEnd - 1 }, bulletPreset } });
    let segIdx = idx;
    for (const seg of segments) {
      if (seg.bold || seg.italic) requests.push({ updateTextStyle: { range: { startIndex: segIdx, endIndex: segIdx + seg.text.length }, textStyle: { bold: !!seg.bold, italic: !!seg.italic }, fields: [seg.bold && 'bold', seg.italic && 'italic'].filter(Boolean).join(',') } });
      segIdx += seg.text.length;
    }
    idx = lineEnd;
  }
  return { requests, endIndex: idx };
}
MDEOF

cat > server.js << 'SERVEREOF'
import express from 'express';
import { Firestore } from '@google-cloud/firestore';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { google } from 'googleapis';
import { z } from 'zod';
import { markdownToDocsRequests } from './markdown-to-docs.js';

const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GCP_PROJECT_ID = '__YOUR_GCP_PROJECT_ID__',
  SERVICE_URL = '__YOUR_CLOUD_RUN_URL__', ADMIN_KEY, PORT = '8080' } = process.env;

const CALLBACK_URL = `${SERVICE_URL}/auth/callback`;
const SCOPES = ['https://www.googleapis.com/auth/documents','https://www.googleapis.com/auth/drive'];
const db = new Firestore({ projectId: GCP_PROJECT_ID });

async function getTokens(userToken) {
  const snap = await db.collection('gdocs_users').doc(userToken).get();
  return snap.exists ? snap.data() : null;
}
async function saveTokens(userToken, tokens) {
  await db.collection('gdocs_users').doc(userToken).set({ refreshToken: tokens.refresh_token, updatedAt: new Date().toISOString() }, { merge: true });
}
function makeOAuthClient() { return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, CALLBACK_URL); }
async function getAuthClient(userToken) {
  const stored = await getTokens(userToken);
  if (!stored?.refreshToken) return null;
  const client = makeOAuthClient();
  client.setCredentials({ refresh_token: stored.refreshToken });
  return client;
}
function getAuthUrl(userToken) {
  return makeOAuthClient().generateAuthUrl({ access_type: 'offline', prompt: 'consent', state: userToken, scope: SCOPES });
}
function notAuth(userToken) {
  return { content: [{ type: 'text', text: `Not authenticated. Open this URL to connect your Google account:\n\n${getAuthUrl(userToken)}\n\nAfter authenticating, try again.` }] };
}
function extractDocId(input) {
  if (!input.includes('/')) return input;
  return input.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1] ?? input;
}
function extractPlainText(doc) {
  return (doc.body?.content ?? []).filter(el => el.paragraph)
    .map(el => (el.paragraph.elements ?? []).map(e => e.textRun?.content ?? '').join('')).join('');
}

function buildMcpServer(userToken) {
  const server = new McpServer({ name: 'google-docs-mcp', version: '2.0.0' });
  async function getApis() {
    const auth = await getAuthClient(userToken);
    if (!auth) return null;
    return { docs: google.docs({ version: 'v1', auth }), drive: google.drive({ version: 'v3', auth }) };
  }
  server.tool('create_document', "Create a Google Doc in the user's own Drive. Supports Markdown.",
    { title: z.string(), content: z.string().optional() },
    async ({ title, content }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const { data } = await apis.docs.documents.create({ requestBody: { title } });
      const id = data.documentId;
      if (content) { const { requests } = markdownToDocsRequests(content, 1); await apis.docs.documents.batchUpdate({ documentId: id, requestBody: { requests } }); }
      return { content: [{ type: 'text', text: JSON.stringify({ documentId: id, title, url: `https://docs.google.com/document/d/${id}/edit` }) }] };
    });
  server.tool('read_document', 'Read a Google Doc', { documentId: z.string() },
    async ({ documentId }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const { data } = await apis.docs.documents.get({ documentId: extractDocId(documentId) });
      return { content: [{ type: 'text', text: `Title: ${data.title}\n\n${extractPlainText(data)}` }] };
    });
  server.tool('update_document', 'Replace body of a Google Doc. Supports Markdown.', { documentId: z.string(), content: z.string() },
    async ({ documentId, content }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const id = extractDocId(documentId);
      const { data } = await apis.docs.documents.get({ documentId: id });
      const endIndex = (data.body.content.at(-1)?.endIndex ?? 2) - 1;
      const deleteReqs = endIndex > 1 ? [{ deleteContentRange: { range: { startIndex: 1, endIndex } } }] : [];
      const { requests } = markdownToDocsRequests(content, 1);
      await apis.docs.documents.batchUpdate({ documentId: id, requestBody: { requests: [...deleteReqs, ...requests] } });
      return { content: [{ type: 'text', text: `Updated: https://docs.google.com/document/d/${id}/edit` }] };
    });
  server.tool('append_text', 'Append text to a Google Doc', { documentId: z.string(), text: z.string() },
    async ({ documentId, text }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const id = extractDocId(documentId);
      const { data } = await apis.docs.documents.get({ documentId: id });
      const endIndex = (data.body.content.at(-1)?.endIndex ?? 2) - 1;
      await apis.docs.documents.batchUpdate({ documentId: id, requestBody: { requests: [{ insertText: { location: { index: endIndex }, text } }] } });
      return { content: [{ type: 'text', text: 'Text appended.' }] };
    });
  server.tool('delete_document', 'Move a Google Doc to trash', { documentId: z.string() },
    async ({ documentId }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      await apis.drive.files.trash({ fileId: extractDocId(documentId), supportsAllDrives: true });
      return { content: [{ type: 'text', text: `Moved to trash.` }] };
    });
  server.tool('list_documents', "List Google Docs. scope='mine' (default), 'sharedWithMe', or 'all' (includes shared drives).",
    { maxResults: z.number().int().min(1).max(50).optional().default(10), scope: z.enum(['mine', 'sharedWithMe', 'all']).optional().default('mine') },
    async ({ maxResults, scope }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      let q = "mimeType='application/vnd.google-apps.document' and trashed=false";
      if (scope === 'mine') q += " and 'me' in owners";
      else if (scope === 'sharedWithMe') q += ' and sharedWithMe=true';
      const { data } = await apis.drive.files.list({ q, pageSize: maxResults, fields: 'files(id,name,modifiedTime,webViewLink,owners,driveId)', orderBy: 'modifiedTime desc', supportsAllDrives: true, includeItemsFromAllDrives: scope === 'all', corpora: scope === 'all' ? 'allDrives' : 'user' });
      return { content: [{ type: 'text', text: JSON.stringify(data.files, null, 2) }] };
    });
  server.tool('search_documents', "Search Google Docs by keyword. scope='mine' (default), 'sharedWithMe', or 'all' (includes shared drives).",
    { query: z.string(), scope: z.enum(['mine', 'sharedWithMe', 'all']).optional().default('mine') },
    async ({ query, scope }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const safe = query.replace(/'/g, "\\'");
      let q = `mimeType='application/vnd.google-apps.document' and trashed=false and fullText contains '${safe}'`;
      if (scope === 'mine') q += " and 'me' in owners";
      else if (scope === 'sharedWithMe') q += ' and sharedWithMe=true';
      const { data } = await apis.drive.files.list({ q, pageSize: 10, fields: 'files(id,name,modifiedTime,webViewLink,owners,driveId)', supportsAllDrives: true, includeItemsFromAllDrives: scope === 'all', corpora: scope === 'all' ? 'allDrives' : 'user' });
      return { content: [{ type: 'text', text: JSON.stringify(data.files, null, 2) }] };
    });
  server.tool('copy_file', 'Copy a file in Google Drive',
    { fileId: z.string(), title: z.string().optional(), parentFolderId: z.string().optional() },
    async ({ fileId, title, parentFolderId }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const requestBody = {};
      if (title) requestBody.name = title;
      if (parentFolderId) requestBody.parents = [parentFolderId];
      const { data } = await apis.drive.files.copy({ fileId, requestBody, fields: 'id,name,mimeType,webViewLink', supportsAllDrives: true });
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    });
  server.tool('create_file', 'Create or upload a file to Google Drive. Set mimeType to application/vnd.google-apps.folder to create a folder.',
    { title: z.string(), mimeType: z.string().optional(), parentFolderId: z.string().optional(), textContent: z.string().optional(), base64Content: z.string().optional(), contentMimeType: z.string().optional(), disableConversion: z.boolean().optional().default(false) },
    async ({ title, mimeType, parentFolderId, textContent, base64Content, contentMimeType, disableConversion }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const requestBody = { name: title };
      if (parentFolderId) requestBody.parents = [parentFolderId];
      let effectiveMimeType = mimeType;
      if (!effectiveMimeType && !disableConversion) {
        if (contentMimeType === 'text/plain') effectiveMimeType = 'application/vnd.google-apps.document';
        else if (contentMimeType === 'text/csv') effectiveMimeType = 'application/vnd.google-apps.spreadsheet';
      }
      if (effectiveMimeType) requestBody.mimeType = effectiveMimeType;
      let result;
      if (textContent !== undefined || base64Content !== undefined) {
        if (!contentMimeType) return { content: [{ type: 'text', text: 'contentMimeType is required when uploading content.' }] };
        const body = textContent !== undefined ? textContent : Buffer.from(base64Content, 'base64');
        const { data } = await apis.drive.files.create({ requestBody, media: { mimeType: contentMimeType, body }, fields: 'id,name,mimeType,webViewLink', supportsAllDrives: true });
        result = data;
      } else {
        const { data } = await apis.drive.files.create({ requestBody, fields: 'id,name,mimeType,webViewLink', supportsAllDrives: true });
        result = data;
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
  server.tool('download_file_content', 'Download a Drive file as base64. For Google Workspace files, exportMimeType is required.',
    { fileId: z.string(), exportMimeType: z.string().optional() },
    async ({ fileId, exportMimeType }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      let response;
      if (exportMimeType) {
        response = await apis.drive.files.export({ fileId, mimeType: exportMimeType }, { responseType: 'arraybuffer' });
      } else {
        response = await apis.drive.files.get({ fileId, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
      }
      const base64 = Buffer.from(response.data).toString('base64');
      return { content: [{ type: 'text', text: JSON.stringify({ base64, mimeType: exportMimeType ?? 'application/octet-stream' }) }] };
    });
  server.tool('get_file_metadata', 'Get metadata of a Google Drive file',
    { fileId: z.string() },
    async ({ fileId }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const { data } = await apis.drive.files.get({ fileId, fields: 'id,name,mimeType,size,createdTime,modifiedTime,webViewLink,parents,owners,shared,driveId', supportsAllDrives: true });
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    });
  server.tool('get_file_permissions', 'List permissions of a Google Drive file',
    { fileId: z.string() },
    async ({ fileId }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const { data } = await apis.drive.permissions.list({ fileId, fields: 'permissions(id,type,role,emailAddress,displayName)', supportsAllDrives: true });
      return { content: [{ type: 'text', text: JSON.stringify(data.permissions) }] };
    });
  server.tool('list_recent_files', "List recent files. scope='mine' (default), 'sharedWithMe', 'all' (includes shared drives), or 'drive' (specific shared drive — requires driveId).",
    { sortOrder: z.enum(['recency', 'lastModified', 'lastModifiedByMe']).optional().default('recency'), pageSize: z.number().int().min(1).max(50).optional().default(10), nextPageToken: z.string().optional(), scope: z.enum(['mine', 'sharedWithMe', 'all', 'drive']).optional().default('mine'), driveId: z.string().optional() },
    async ({ sortOrder, pageSize, nextPageToken, scope, driveId }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const orderByMap = { recency: 'recency desc', lastModified: 'modifiedTime desc', lastModifiedByMe: 'modifiedByMeTime desc' };
      let q = 'trashed=false';
      if (scope === 'mine') q += " and 'me' in owners";
      else if (scope === 'sharedWithMe') q += ' and sharedWithMe=true';
      const params = { orderBy: orderByMap[sortOrder], pageSize, pageToken: nextPageToken, fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,size,owners,driveId)', q, supportsAllDrives: true, includeItemsFromAllDrives: scope === 'all' || scope === 'drive' };
      if (scope === 'drive') {
        if (!driveId) return { content: [{ type: 'text', text: 'driveId is required when scope=drive' }] };
        params.corpora = 'drive'; params.driveId = driveId;
      } else if (scope === 'all') { params.corpora = 'allDrives'; } else { params.corpora = 'user'; }
      const { data } = await apis.drive.files.list(params);
      return { content: [{ type: 'text', text: JSON.stringify({ files: data.files, nextPageToken: data.nextPageToken }) }] };
    });
  server.tool('move_file', 'Move a file or folder to a different parent folder (works across My Drive and shared drives). Optionally rename.',
    { fileId: z.string(), newParentFolderId: z.string(), newName: z.string().optional() },
    async ({ fileId, newParentFolderId, newName }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const { data: current } = await apis.drive.files.get({ fileId, fields: 'parents', supportsAllDrives: true });
      const removeParents = (current.parents ?? []).join(',');
      const requestBody = newName ? { name: newName } : {};
      const { data } = await apis.drive.files.update({ fileId, addParents: newParentFolderId, removeParents, requestBody, fields: 'id,name,parents,webViewLink,driveId', supportsAllDrives: true });
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    });
  server.tool('list_shared_drives', 'List the shared drives the user has access to',
    { pageSize: z.number().int().min(1).max(100).optional().default(20), nextPageToken: z.string().optional() },
    async ({ pageSize, nextPageToken }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const { data } = await apis.drive.drives.list({ pageSize, pageToken: nextPageToken, fields: 'nextPageToken,drives(id,name,createdTime)' });
      return { content: [{ type: 'text', text: JSON.stringify({ drives: data.drives, nextPageToken: data.nextPageToken }) }] };
    });
  server.tool('read_file_content', 'Read content of a Google Drive file as text (supports Google Docs, Sheets, Slides)',
    { fileId: z.string() },
    async ({ fileId }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const { data: meta } = await apis.drive.files.get({ fileId, fields: 'mimeType,name', supportsAllDrives: true });
      const exportMap = { 'application/vnd.google-apps.document': 'text/plain', 'application/vnd.google-apps.spreadsheet': 'text/csv', 'application/vnd.google-apps.presentation': 'text/plain' };
      const exportMime = exportMap[meta.mimeType];
      if (!exportMime) return { content: [{ type: 'text', text: `Cannot read ${meta.mimeType} as text. Use download_file_content instead.` }] };
      const response = await apis.drive.files.export({ fileId, mimeType: exportMime }, { responseType: 'text' });
      return { content: [{ type: 'text', text: `File: ${meta.name}\n\n${response.data}` }] };
    });
  server.tool('search_files', "Search any files in Google Drive using Drive query syntax. scope='user' (default), 'allDrives' (includes shared drives), or 'drive' (specific shared drive — requires driveId).",
    { query: z.string(), pageSize: z.number().int().min(1).max(50).optional().default(10), nextPageToken: z.string().optional(), scope: z.enum(['user', 'allDrives', 'drive']).optional().default('user'), driveId: z.string().optional() },
    async ({ query, pageSize, nextPageToken, scope, driveId }) => {
      const apis = await getApis(); if (!apis) return notAuth(userToken);
      const params = { q: query, pageSize, pageToken: nextPageToken, fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,size,owners,driveId)', supportsAllDrives: true, includeItemsFromAllDrives: scope !== 'user' };
      if (scope === 'drive') {
        if (!driveId) return { content: [{ type: 'text', text: 'driveId is required when scope=drive' }] };
        params.corpora = 'drive'; params.driveId = driveId;
      } else if (scope === 'allDrives') { params.corpora = 'allDrives'; } else { params.corpora = 'user'; }
      const { data } = await apis.drive.files.list(params);
      return { content: [{ type: 'text', text: JSON.stringify({ files: data.files, nextPageToken: data.nextPageToken }) }] };
    });
  return server;
}

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, Authorization, mcp-session-id');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.get('/auth/start', (req, res) => {
  const { userToken } = req.query;
  if (!userToken) return res.status(400).send('Missing userToken');
  res.redirect(getAuthUrl(userToken));
});
app.get('/auth/callback', async (req, res) => {
  const { code, state: userToken } = req.query;
  if (!code || !userToken) return res.status(400).send('Missing code or state');
  try {
    const { tokens } = await makeOAuthClient().getToken(code);
    await saveTokens(userToken, tokens);
    res.send(`<h2 style="font-family:sans-serif;color:green">✓ Google account connected!</h2><p style="font-family:sans-serif">Close this tab. Your API key for Onyx is: <strong>${userToken}</strong></p>`);
  } catch (err) { res.status(500).send('Auth failed: ' + err.message); }
});
app.get('/admin/users', async (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  const snap = await db.collection('gdocs_users').get();
  res.json(snap.docs.map(d => ({ userToken: d.id, updatedAt: d.data().updatedAt })));
});
app.get('/health', (_, res) => res.json({ status: 'ok', version: '3.2.0' }));

function extractUserToken(req) {
  return req.headers['x-api-key'] ?? req.headers['authorization']?.replace('Bearer ', '') ?? req.query.apiKey ?? 'anonymous';
}
app.all('/mcp', async (req, res) => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await buildMcpServer(extractUserToken(req)).connect(transport);
  await transport.handleRequest(req, res, req.body);
});
const sseTransports = {};
app.get('/sse', async (req, res) => {
  const userToken = extractUserToken(req);
  const transport = new SSEServerTransport('/messages', res);
  sseTransports[transport.sessionId] = { transport, userToken };
  res.on('close', () => delete sseTransports[transport.sessionId]);
  await buildMcpServer(userToken).connect(transport);
});
app.post('/messages', async (req, res) => {
  const entry = sseTransports[req.query.sessionId];
  if (!entry) return res.status(404).json({ error: 'Session not found' });
  await entry.transport.handlePostMessage(req, res);
});
app.listen(Number(PORT), () => console.log(`google-docs-mcp v2 on :${PORT}`));
SERVEREOF

echo "==> Deploying to Cloud Run..."
gcloud run deploy "$SERVICE" \
  --source . \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --allow-unauthenticated \
  --set-env-vars "GOOGLE_CLIENT_ID=${GOOGLE_CLIENT_ID},GOOGLE_CLIENT_SECRET=${GOOGLE_CLIENT_SECRET},GCP_PROJECT_ID=${PROJECT_ID},SERVICE_URL=${SERVICE_URL},ADMIN_KEY=${ADMIN_KEY}"

echo ""
echo "==> Done! Google Drive+Docs MCP v3 deployed."
echo "  Health  : ${SERVICE_URL}/health"
echo "  MCP URL : ${SERVICE_URL}/mcp"
echo ""
echo "IMPORTANT — Add this redirect URI to your OAuth client in GCP Console:"
echo "  ${SERVICE_URL}/auth/callback"
echo ""
echo "Each user authenticates by visiting:"
echo "  ${SERVICE_URL}/auth/start?userToken=their-email@gmail.com"
