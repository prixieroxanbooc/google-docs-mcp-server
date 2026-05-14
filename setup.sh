#!/bin/bash
# Google Drive MCP Server - Initial Google Cloud Setup
# Run this script once to enable the required APIs in your GCP project.
#
# Usage:
#   export PROJECT_ID="your-gcp-project-id"
#   bash setup.sh

set -e

PROJECT_ID="${PROJECT_ID:-your-gcp-project-id}"

echo "==> Project: $PROJECT_ID"

echo ""
echo "[1/2] Enabling Google Drive API..."
gcloud services enable drive.googleapis.com --project="$PROJECT_ID"

echo "[2/2] Enabling Google Drive MCP API..."
gcloud services enable drivemcp.googleapis.com --project="$PROJECT_ID"

echo ""
echo "APIs enabled successfully."
echo ""
echo "Next: Create an OAuth 2.0 Client ID in the Cloud Console"
echo "  https://console.cloud.google.com/auth/clients?project=your-gcp-project-id"
echo ""
echo "  Application type : Desktop app"
echo "  Name             : Drive MCP Client"
echo ""
echo "  For Claude (claude.ai custom connectors), also add this Redirect URI:"
echo "  https://claude.ai/api/mcp/auth_callback"
echo ""
echo "  Copy the Client ID and Client Secret, then update configs/ with your values."
