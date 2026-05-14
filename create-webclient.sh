#!/bin/bash
# Creates a Web Application OAuth 2.0 client with all redirect URIs needed
# for Claude, ChatGPT, Gemini CLI, and Onyx.
#
# Usage:
#   bash create-webclient.sh

set -e

PROJECT_ID="your-gcp-project-id"

echo "==> Authenticating with Google Cloud..."
gcloud auth login --project="$PROJECT_ID"

echo ""
echo "==> Getting access token..."
ACCESS_TOKEN=$(gcloud auth print-access-token)

echo "==> Getting project number..."
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format="value(projectNumber)")
echo "    Project number: $PROJECT_NUMBER"

echo ""
echo "==> Creating Web Application OAuth 2.0 client..."

RESPONSE=$(curl -s -X POST \
  "https://oauth2.googleapis.com/v1/projects/${PROJECT_NUMBER}/clients" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "displayName": "Drive MCP Web Client",
    "clientType": "CLIENT_TYPE_WEB",
    "redirectUris": [
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/aip/mcp/oauth/callback",
      "http://localhost",
      "http://localhost:8080"
    ]
  }')

echo "$RESPONSE" | python3 -c "
import sys, json
data = json.load(sys.stdin)
if 'error' in data:
    print('ERROR:', data['error'].get('message', data['error']))
    sys.exit(1)
client_id     = data.get('clientId', data.get('name','?'))
client_secret = data.get('clientSecret', '?')
print()
print('OAuth client created successfully!')
print()
print('  Client ID     :', client_id)
print('  Client Secret :', client_secret)
print()
print('Copy these values into configs/ to replace the old Desktop app credentials.')
" 2>/dev/null || {
  echo ""
  echo "Automatic creation failed or requires Console. Use this direct link instead:"
  echo ""
  echo "  https://console.cloud.google.com/apis/credentials/oauthclient?project=${PROJECT_ID}"
  echo ""
  echo "Fill in:"
  echo "  Application type : Web application"
  echo "  Name             : Drive MCP Web Client"
  echo ""
  echo "  Authorized redirect URIs (add all four):"
  echo "    https://claude.ai/api/mcp/auth_callback"
  echo "    https://chatgpt.com/aip/mcp/oauth/callback"
  echo "    http://localhost"
  echo "    http://localhost:8080"
  echo ""
  echo "Then download the JSON and run: bash update-configs.sh <path-to-client_secret.json>"
}
