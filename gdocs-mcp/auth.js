/**
 * Run this ONCE locally to get your Google refresh token.
 *
 * Usage:
 *   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... node auth.js
 */
import { google } from 'googleapis';
import http from 'http';

const CLIENT_ID     = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI  = 'http://localhost:8080';

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET before running.');
  process.exit(1);
}

const oauth2Client = new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, REDIRECT_URI);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: 'offline',
  prompt: 'consent',
  scope: [
    'https://www.googleapis.com/auth/documents',
    'https://www.googleapis.com/auth/drive',
  ],
});

console.log('\n1. Open this URL in your browser:\n');
console.log('   ' + authUrl);
console.log('\n2. Sign in and allow access.');
console.log('3. Waiting for Google to redirect to localhost:8080...\n');

const server = http.createServer(async (req, res) => {
  const url  = new URL(req.url, REDIRECT_URI);
  const code = url.searchParams.get('code');

  if (!code) {
    res.writeHead(400);
    res.end('No code found.');
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<h2>Success! You can close this tab and return to the terminal.</h2>');
  server.close();

  try {
    const { tokens } = await oauth2Client.getToken(code);
    console.log('Refresh token obtained!\n');
    console.log('GOOGLE_REFRESH_TOKEN=' + tokens.refresh_token);
    console.log('\nNow run:');
    console.log('  export GOOGLE_REFRESH_TOKEN="' + tokens.refresh_token + '"');
    console.log('  export MCP_API_KEY="your-secret-key"');
    console.log('  bash deploy.sh');
  } catch (err) {
    console.error('Token exchange failed:', err.message);
  }
});

server.listen(8080, () => {
  console.log('Listening on http://localhost:8080 ...');
});
