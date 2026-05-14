import express from 'express';
import { Firestore } from '@google-cloud/firestore';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { google } from 'googleapis';
import { z } from 'zod';
import { markdownToDocsRequests } from './markdown-to-docs.js';

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GCP_PROJECT_ID = 'your-gcp-project-id',
  SERVICE_URL = 'https://your-service-url.a.run.app',
  ADMIN_KEY,
  PORT = '8080',
} = process.env;

const CALLBACK_URL = `${SERVICE_URL}/auth/callback`;
const SCOPES = [
  'https://www.googleapis.com/auth/documents',
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/userinfo.email',
];

const db = new Firestore({ projectId: GCP_PROJECT_ID });

// ── Token storage (Firestore) ─────────────────────────────────────────────

async function getTokens(userToken) {
  const snap = await db.collection('gdocs_users').doc(userToken).get();
  return snap.exists ? snap.data() : null;
}

async function saveTokens(userToken, tokens) {
  await db.collection('gdocs_users').doc(userToken).set({
    refreshToken: tokens.refresh_token,
    updatedAt: new Date().toISOString(),
  }, { merge: true });
}

function makeOAuthClient() {
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, CALLBACK_URL);
}

async function getAuthClient(userToken) {
  const stored = await getTokens(userToken);
  if (!stored?.refreshToken) return null;
  const client = makeOAuthClient();
  client.setCredentials({ refresh_token: stored.refreshToken });
  return client;
}

function authUrl(userToken) {
  return makeOAuthClient().generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    state: userToken,
    scope: SCOPES,
    login_hint: userToken,
  });
}

function notAuthenticatedResponse(userToken) {
  return {
    content: [{
      type: 'text',
      text: `Not authenticated. Open this URL in your browser to connect your Google account:\n\n${authUrl(userToken)}\n\nAfter authenticating, try again.`,
    }],
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────

function extractDocId(input) {
  if (!input.includes('/')) return input;
  return input.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1] ?? input;
}

function extractPlainText(doc) {
  return (doc.body?.content ?? [])
    .filter(el => el.paragraph)
    .map(el => (el.paragraph.elements ?? []).map(e => e.textRun?.content ?? '').join(''))
    .join('');
}

// ── MCP Server factory ────────────────────────────────────────────────────

function buildMcpServer(userToken) {
  const server = new McpServer({ name: 'google-docs-mcp', version: '2.0.0' });

  async function getApis() {
    const auth = await getAuthClient(userToken);
    if (!auth) return null;
    return {
      docs:  google.docs({ version: 'v1', auth }),
      drive: google.drive({ version: 'v3', auth }),
    };
  }

  server.tool('create_document',
    'Create a new Google Doc in the authenticated user\'s Drive. Supports Markdown.',
    { title: z.string(), content: z.string().optional() },
    async ({ title, content }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const { data } = await apis.docs.documents.create({ requestBody: { title } });
      const id = data.documentId;
      if (content) {
        const { requests } = markdownToDocsRequests(content, 1);
        await apis.docs.documents.batchUpdate({ documentId: id, requestBody: { requests } });
      }
      return { content: [{ type: 'text', text: JSON.stringify({ documentId: id, title, url: `https://docs.google.com/document/d/${id}/edit` }) }] };
    });

  server.tool('read_document', 'Read a Google Doc',
    { documentId: z.string() },
    async ({ documentId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractDocId(documentId);
      const { data } = await apis.docs.documents.get({ documentId: id });
      return { content: [{ type: 'text', text: `Title: ${data.title}\n\n${extractPlainText(data)}` }] };
    });

  server.tool('update_document',
    'Replace entire body of a Google Doc. Supports Markdown.',
    { documentId: z.string(), content: z.string() },
    async ({ documentId, content }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractDocId(documentId);
      const { data } = await apis.docs.documents.get({ documentId: id });
      const endIndex = (data.body.content.at(-1)?.endIndex ?? 2) - 1;
      const deleteReqs = endIndex > 1 ? [{ deleteContentRange: { range: { startIndex: 1, endIndex } } }] : [];
      const { requests } = markdownToDocsRequests(content, 1);
      await apis.docs.documents.batchUpdate({ documentId: id, requestBody: { requests: [...deleteReqs, ...requests] } });
      return { content: [{ type: 'text', text: `Updated: https://docs.google.com/document/d/${id}/edit` }] };
    });

  server.tool('append_text', 'Append text to a Google Doc',
    { documentId: z.string(), text: z.string() },
    async ({ documentId, text }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractDocId(documentId);
      const { data } = await apis.docs.documents.get({ documentId: id });
      const endIndex = (data.body.content.at(-1)?.endIndex ?? 2) - 1;
      await apis.docs.documents.batchUpdate({ documentId: id, requestBody: { requests: [{ insertText: { location: { index: endIndex }, text } }] } });
      return { content: [{ type: 'text', text: `Text appended.` }] };
    });

  server.tool('delete_document', 'Move a Google Doc to trash',
    { documentId: z.string() },
    async ({ documentId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractDocId(documentId);
      await apis.drive.files.trash({ fileId: id, supportsAllDrives: true });
      return { content: [{ type: 'text', text: `Moved to trash: ${id}` }] };
    });

  server.tool('list_documents',
    "List Google Docs. scope='mine' (default), 'sharedWithMe', or 'all' (includes shared drives).",
    {
      maxResults: z.number().int().min(1).max(50).optional().default(10),
      scope: z.enum(['mine', 'sharedWithMe', 'all']).optional().default('mine'),
    },
    async ({ maxResults, scope }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      let q = "mimeType='application/vnd.google-apps.document' and trashed=false";
      if (scope === 'mine') q += " and 'me' in owners";
      else if (scope === 'sharedWithMe') q += ' and sharedWithMe=true';
      const { data } = await apis.drive.files.list({
        q,
        pageSize: maxResults,
        fields: 'files(id,name,modifiedTime,webViewLink,owners,driveId)',
        orderBy: 'modifiedTime desc',
        supportsAllDrives: true,
        includeItemsFromAllDrives: scope === 'all',
        corpora: scope === 'all' ? 'allDrives' : 'user',
      });
      return { content: [{ type: 'text', text: JSON.stringify(data.files, null, 2) }] };
    });

  server.tool('search_documents',
    "Search Google Docs by keyword. scope='mine' (default), 'sharedWithMe', or 'all' (includes shared drives).",
    {
      query: z.string(),
      scope: z.enum(['mine', 'sharedWithMe', 'all']).optional().default('mine'),
    },
    async ({ query, scope }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const safe = query.replace(/'/g, "\\'");
      let q = `mimeType='application/vnd.google-apps.document' and trashed=false and fullText contains '${safe}'`;
      if (scope === 'mine') q += " and 'me' in owners";
      else if (scope === 'sharedWithMe') q += ' and sharedWithMe=true';
      const { data } = await apis.drive.files.list({
        q,
        pageSize: 10,
        fields: 'files(id,name,modifiedTime,webViewLink,owners,driveId)',
        supportsAllDrives: true,
        includeItemsFromAllDrives: scope === 'all',
        corpora: scope === 'all' ? 'allDrives' : 'user',
      });
      return { content: [{ type: 'text', text: JSON.stringify(data.files, null, 2) }] };
    });

  server.tool('copy_file', 'Copy a file in Google Drive',
    { fileId: z.string(), title: z.string().optional(), parentFolderId: z.string().optional() },
    async ({ fileId, title, parentFolderId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const requestBody = {};
      if (title) requestBody.name = title;
      if (parentFolderId) requestBody.parents = [parentFolderId];
      const { data } = await apis.drive.files.copy({ fileId, requestBody, fields: 'id,name,mimeType,webViewLink', supportsAllDrives: true });
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    });

  server.tool('create_file',
    'Create or upload a file to Google Drive. Set mimeType to application/vnd.google-apps.folder to create a folder.',
    {
      title: z.string(),
      mimeType: z.string().optional(),
      parentFolderId: z.string().optional(),
      textContent: z.string().optional(),
      base64Content: z.string().optional(),
      contentMimeType: z.string().optional(),
      disableConversion: z.boolean().optional().default(false),
    },
    async ({ title, mimeType, parentFolderId, textContent, base64Content, contentMimeType, disableConversion }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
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
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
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
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const { data } = await apis.drive.files.get({ fileId, fields: 'id,name,mimeType,size,createdTime,modifiedTime,webViewLink,parents,owners,shared,driveId', supportsAllDrives: true });
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    });

  server.tool('get_file_permissions', 'List permissions of a Google Drive file',
    { fileId: z.string() },
    async ({ fileId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const { data } = await apis.drive.permissions.list({ fileId, fields: 'permissions(id,type,role,emailAddress,displayName)', supportsAllDrives: true });
      return { content: [{ type: 'text', text: JSON.stringify(data.permissions) }] };
    });

  server.tool('list_recent_files',
    "List recent files. scope='mine' (default), 'sharedWithMe', 'all' (includes shared drives), or 'drive' (specific shared drive — requires driveId).",
    {
      sortOrder: z.enum(['recency', 'lastModified', 'lastModifiedByMe']).optional().default('recency'),
      pageSize: z.number().int().min(1).max(50).optional().default(10),
      nextPageToken: z.string().optional(),
      scope: z.enum(['mine', 'sharedWithMe', 'all', 'drive']).optional().default('mine'),
      driveId: z.string().optional(),
    },
    async ({ sortOrder, pageSize, nextPageToken, scope, driveId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const orderByMap = { recency: 'recency desc', lastModified: 'modifiedTime desc', lastModifiedByMe: 'modifiedByMeTime desc' };
      let q = 'trashed=false';
      if (scope === 'mine') q += " and 'me' in owners";
      else if (scope === 'sharedWithMe') q += ' and sharedWithMe=true';
      const params = {
        orderBy: orderByMap[sortOrder],
        pageSize,
        pageToken: nextPageToken,
        fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,size,owners,driveId)',
        q,
        supportsAllDrives: true,
        includeItemsFromAllDrives: scope === 'all' || scope === 'drive',
      };
      if (scope === 'drive') {
        if (!driveId) return { content: [{ type: 'text', text: 'driveId is required when scope=drive' }] };
        params.corpora = 'drive';
        params.driveId = driveId;
      } else if (scope === 'all') {
        params.corpora = 'allDrives';
      } else {
        params.corpora = 'user';
      }
      const { data } = await apis.drive.files.list(params);
      return { content: [{ type: 'text', text: JSON.stringify({ files: data.files, nextPageToken: data.nextPageToken }) }] };
    });

  server.tool('move_file',
    'Move a file or folder to a different parent folder (works across My Drive and shared drives). Optionally rename.',
    { fileId: z.string(), newParentFolderId: z.string(), newName: z.string().optional() },
    async ({ fileId, newParentFolderId, newName }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const { data: current } = await apis.drive.files.get({ fileId, fields: 'parents', supportsAllDrives: true });
      const removeParents = (current.parents ?? []).join(',');
      const requestBody = newName ? { name: newName } : {};
      const { data } = await apis.drive.files.update({
        fileId,
        addParents: newParentFolderId,
        removeParents,
        requestBody,
        fields: 'id,name,parents,webViewLink,driveId',
        supportsAllDrives: true,
      });
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    });

  server.tool('list_shared_drives', 'List the shared drives the user has access to',
    { pageSize: z.number().int().min(1).max(100).optional().default(20), nextPageToken: z.string().optional() },
    async ({ pageSize, nextPageToken }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const { data } = await apis.drive.drives.list({ pageSize, pageToken: nextPageToken, fields: 'nextPageToken,drives(id,name,createdTime)' });
      return { content: [{ type: 'text', text: JSON.stringify({ drives: data.drives, nextPageToken: data.nextPageToken }) }] };
    });

  server.tool('read_file_content', 'Read content of a Google Drive file as text (supports Google Docs, Sheets, Slides)',
    { fileId: z.string() },
    async ({ fileId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const { data: meta } = await apis.drive.files.get({ fileId, fields: 'mimeType,name', supportsAllDrives: true });
      const exportMap = {
        'application/vnd.google-apps.document': 'text/plain',
        'application/vnd.google-apps.spreadsheet': 'text/csv',
        'application/vnd.google-apps.presentation': 'text/plain',
      };
      const exportMime = exportMap[meta.mimeType];
      if (!exportMime) return { content: [{ type: 'text', text: `Cannot read ${meta.mimeType} as text. Use download_file_content instead.` }] };
      const response = await apis.drive.files.export({ fileId, mimeType: exportMime }, { responseType: 'text' });
      return { content: [{ type: 'text', text: `File: ${meta.name}\n\n${response.data}` }] };
    });

  server.tool('search_files',
    "Search any files in Google Drive using Drive query syntax. scope='user' (default), 'allDrives' (includes shared drives), or 'drive' (specific shared drive — requires driveId).",
    {
      query: z.string(),
      pageSize: z.number().int().min(1).max(50).optional().default(10),
      nextPageToken: z.string().optional(),
      scope: z.enum(['user', 'allDrives', 'drive']).optional().default('user'),
      driveId: z.string().optional(),
    },
    async ({ query, pageSize, nextPageToken, scope, driveId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const params = {
        q: query,
        pageSize,
        pageToken: nextPageToken,
        fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,size,owners,driveId)',
        supportsAllDrives: true,
        includeItemsFromAllDrives: scope !== 'user',
      };
      if (scope === 'drive') {
        if (!driveId) return { content: [{ type: 'text', text: 'driveId is required when scope=drive' }] };
        params.corpora = 'drive';
        params.driveId = driveId;
      } else if (scope === 'allDrives') {
        params.corpora = 'allDrives';
      } else {
        params.corpora = 'user';
      }
      const { data } = await apis.drive.files.list(params);
      return { content: [{ type: 'text', text: JSON.stringify({ files: data.files, nextPageToken: data.nextPageToken }) }] };
    });

  return server;
}

// ── Express app ───────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, Authorization, mcp-session-id');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ── Auth endpoints ────────────────────────────────────────────────────────

app.get('/auth', (_req, res) => {
  res.send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Google Docs MCP — Sign In</title>
<style>
  body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#f5f5f5}
  .card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:400px;width:100%;text-align:center}
  h1{margin:0 0 .5rem;font-size:1.4rem}
  p{color:#555;font-size:.95rem;margin:0 0 1.5rem}
  input{width:100%;padding:.7rem;font-size:1rem;border:1px solid #ccc;border-radius:8px;box-sizing:border-box;margin-bottom:1rem}
  button{width:100%;padding:.75rem;font-size:1rem;background:#4285f4;color:#fff;border:none;border-radius:8px;cursor:pointer}
  button:hover{background:#3367d6}
</style></head><body>
<div class="card">
  <h1>Google Docs & Drive MCP</h1>
  <p>Enter your email to authorize access.</p>
  <form onsubmit="event.preventDefault(); const e=document.getElementById('email').value.trim(); if(e) window.location.href='/auth/start?userToken='+encodeURIComponent(e);">
    <input id="email" type="email" placeholder="you@example.com" required>
    <button type="submit">Authorize with Google</button>
  </form>
</div>
</body></html>`);
});

app.get('/auth/start', (req, res) => {
  const userToken = req.query.userToken;
  if (!userToken) return res.status(400).send('Missing userToken parameter.');
  res.redirect(authUrl(userToken));
});

app.get('/auth/callback', async (req, res) => {
  const { code, state: userToken, error: oauthError } = req.query;

  if (oauthError) {
    const hint = oauthError === 'access_denied'
      ? ' Most likely cause: the Google OAuth app is still in Testing mode and your account has not been added as a test user.'
      : '';
    return res.status(400).send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization Error</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#fef2f2}.card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:480px;width:100%;text-align:center}h1{color:#dc2626;margin:0 0 1rem;font-size:1.4rem}.reason{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:.75rem 1rem;color:#b91c1c;font-size:.9rem;margin-bottom:1.5rem;word-break:break-word}a{display:inline-block;padding:.75rem 1.5rem;background:#4285f4;color:#fff;text-decoration:none;border-radius:8px;font-size:1rem}a:hover{background:#3367d6}</style></head><body>
<div class="card"><h1>Authorization Failed</h1><div class="reason">Google OAuth error: "${oauthError}".${hint}</div><a href="/auth">Try Again</a></div></body></html>`);
  }

  if (!code || !userToken) return res.status(400).send('Missing code or state.');
  try {
    const client = makeOAuthClient();
    const { tokens } = await client.getToken(code);

    // Verify the Google account email matches the claimed userToken
    client.setCredentials(tokens);
    const oauth2 = google.oauth2({ version: 'v2', auth: client });
    const { data: profile } = await oauth2.userinfo.get();
    const googleEmail = profile.email?.toLowerCase();
    const claimedEmail = userToken.toLowerCase();

    if (googleEmail !== claimedEmail) {
      return res.status(403).send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email Mismatch</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#fef2f2}.card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:480px;width:100%;text-align:center}h1{color:#dc2626;margin:0 0 1rem;font-size:1.4rem}.reason{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:.75rem 1rem;color:#b91c1c;font-size:.9rem;margin-bottom:1.5rem;word-break:break-word}a{display:inline-block;padding:.75rem 1.5rem;background:#4285f4;color:#fff;text-decoration:none;border-radius:8px;font-size:1rem}a:hover{background:#3367d6}</style></head><body>
<div class="card"><h1>Email Mismatch</h1><div class="reason">You logged in as <strong>${googleEmail}</strong> but your API key is <strong>${claimedEmail}</strong>. You can only authorize your own email. Make sure your API key in Onyx matches your Google account email.</div><a href="/auth">Try Again</a></div></body></html>`);
    }

    await saveTokens(userToken, tokens);
    res.send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorized!</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#f0fdf4}.card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:400px;width:100%;text-align:center}h1{color:#16a34a;margin:0 0 1rem;font-size:1.4rem}p{color:#555;font-size:.95rem;line-height:1.5;margin:0}</style></head><body>
<div class="card"><h1>Google Docs Connected!</h1><p>You can now close this tab.</p></div></body></html>`);
  } catch (err) {
    res.status(500).send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization Error</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#fef2f2}.card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:480px;width:100%;text-align:center}h1{color:#dc2626;margin:0 0 1rem;font-size:1.4rem}.reason{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:.75rem 1rem;color:#b91c1c;font-size:.9rem;margin-bottom:1.5rem;word-break:break-word}a{display:inline-block;padding:.75rem 1.5rem;background:#4285f4;color:#fff;text-decoration:none;border-radius:8px;font-size:1rem}a:hover{background:#3367d6}</style></head><body>
<div class="card"><h1>Authorization Failed</h1><div class="reason">${err.message.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div><a href="/auth">Try Again</a></div></body></html>`);
  }
});

// ── Admin: list registered users ──────────────────────────────────────────

app.get('/admin/users', async (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  const snap = await db.collection('gdocs_users').get();
  const users = snap.docs.map(d => ({ userToken: d.id, updatedAt: d.data().updatedAt }));
  res.json(users);
});

app.delete('/admin/users/:email', async (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  await db.collection('gdocs_users').doc(req.params.email).delete();
  res.json({ deleted: req.params.email });
});

app.get('/health', (_, res) => res.json({ status: 'ok', version: '3.2.0' }));

// ── MCP transport: extract userToken from x-api-key ───────────────────────

function extractUserToken(req) {
  return req.headers['x-api-key']
    ?? req.headers['authorization']?.replace('Bearer ', '')
    ?? req.query.apiKey
    ?? null;
}

// Streamable HTTP (Claude, ChatGPT, Onyx /mcp)
app.all('/mcp', async (req, res) => {
  const userToken = extractUserToken(req);
  if (!userToken) {
    return res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'x-api-key header (user email) required' },
      id: null,
    });
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await buildMcpServer(userToken).connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// SSE fallback
const sseTransports = {};
app.get('/sse', async (req, res) => {
  const userToken = extractUserToken(req);
  if (!userToken) return res.status(401).json({ error: 'x-api-key header (user email) required' });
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
