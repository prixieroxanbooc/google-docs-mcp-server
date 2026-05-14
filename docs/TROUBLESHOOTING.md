# Troubleshooting

## "Not authenticated" error from a tool

The user hasn't run the OAuth flow yet, or their token expired/was revoked.

**Fix:** Have them visit `<SERVICE_URL>/auth/start?userToken=their-email@gmail.com` and re-authorize.

## `redirect_uri_mismatch` during /auth/start

The Cloud Run callback URL is not registered on the OAuth client.

**Fix:** GCP Console → APIs & Services → Credentials → edit Web app client → add `<SERVICE_URL>/auth/callback` to Authorized redirect URIs.

## OAuth consent screen says "App not verified" or blocks login

The OAuth app is in **Testing** mode and the user isn't a listed test user.

**Fix:** APIs & Services → OAuth consent screen → Audience → **Publish App**.

## Documents are saving to the wrong Drive

User authenticated with the wrong account, or the API key in the MCP client doesn't match the email used during `/auth/start`.

**Fix:**
- Check `<SERVICE_URL>/admin/users` (with `x-admin-key` header) to see which emails are registered
- Make sure the user's MCP client `x-api-key` matches one of those emails exactly
- If they authenticated under the wrong Google account, re-run `/auth/start` after signing out of Google in their browser

## Cloud Run cold start is slow

First request after idle can take 5–10 seconds. This is normal for Cloud Run with min instances = 0.

**Fix (optional):** Set min instances to 1 in Cloud Run console (costs a bit more but eliminates cold starts).

## `gcloud firestore databases create` says "already exists"

Harmless — the script ignores this error and continues.

## Deploy fails with permission errors on Firestore

The Cloud Run service account doesn't have Firestore access yet.

**Fix:** The deploy script handles this automatically with the `roles/datastore.user` IAM binding. If it failed, run the binding command manually:
```bash
gcloud projects add-iam-policy-binding "<PROJECT_ID>" \
  --member="serviceAccount:<PROJECT_NUMBER>-compute@developer.gserviceaccount.com" \
  --role="roles/datastore.user"
```

## Onyx says "create_file from DRIVE MCP requires authentication"

This is for Google's **official** Drive MCP at `drivemcp.googleapis.com`, not this server. Either:
- Re-authenticate via Onyx's MCP dropdown (if popup is blocked, allow popups for the Onyx domain)
- Or remove the official Drive MCP and use this server instead — it has equivalent tools (`list_recent_files`, `search_files`, `create_file`, etc.)
