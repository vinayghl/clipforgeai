import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import httpx

from app.services.storage import assert_safe_id
from app.services.token_crypto import TokenEncryptionService

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke"
YOUTUBE_CHANNELS_URL = "https://www.googleapis.com/youtube/v3/channels"

YOUTUBE_SCOPES = [
    "https://www.googleapis.com/auth/youtube.upload",
    "https://www.googleapis.com/auth/youtube.readonly",
    "https://www.googleapis.com/auth/yt-analytics.readonly",
]


class OAuthConfigurationError(RuntimeError):
    """Raised when required Google OAuth credentials are missing."""


class OAuthStateError(ValueError):
    """Raised when OAuth state validation fails (missing, tampered, expired, or replayed)."""


class OAuthExchangeError(RuntimeError):
    """Raised when Google OAuth token exchange or channel fetch fails."""


def get_youtube_redirect_uri() -> str:
    configured = os.getenv("YOUTUBE_REDIRECT_URI", "").strip()
    if configured:
        return configured
    app_url = os.getenv("APP_URL", "").strip().rstrip("/")
    if app_url and app_url != "MY_APP_URL":
        return f"{app_url}/api/youtube/callback"
    return "http://localhost:8000/api/youtube/callback"


def get_oauth_client_credentials() -> tuple[str, str]:
    client_id = os.getenv("YOUTUBE_CLIENT_ID", "").strip()
    client_secret = os.getenv("YOUTUBE_CLIENT_SECRET", "").strip()
    if not client_id or not client_secret:
        raise OAuthConfigurationError(
            "YouTube OAuth is not configured on the backend. "
            "Set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET environment variables."
        )
    return client_id, client_secret


class OAuthStateManager:
    """
    HMAC-SHA256 signed, single-use anti-CSRF state manager persisted on disk and bound to user UID.
    """

    def __init__(self, ttl_seconds: int = 600) -> None:
        self._ttl_seconds = ttl_seconds
        secret = (
            os.getenv("OAUTH_STATE_SECRET", "").strip()
            or os.getenv("TOKEN_ENCRYPTION_KEY", "").strip()
        )
        self._secret = secret.encode("utf-8") if secret else secrets.token_bytes(32)
        store_dir = Path(os.getenv("TOKEN_STORE_DIR", "./data/youtube_tokens")).resolve()
        self._ledger_path = store_dir / ".oauth_states_py.json"

    def _read_ledger(self) -> dict[str, int]:
        if not self._ledger_path.exists():
            return {}
        try:
            data = json.loads(self._ledger_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _write_ledger(self, ledger: dict[str, int]) -> None:
        self._ledger_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._ledger_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(ledger), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        tmp.replace(self._ledger_path)

    def _prune_expired(self, ledger: dict[str, int], now: int) -> dict[str, int]:
        return {nonce: int(exp) for nonce, exp in ledger.items() if int(exp) >= now}

    def create_state(self, uid: str, origin: str = "") -> str:
        safe_uid = assert_safe_id(uid, "uid")
        now = int(time.time())
        ledger = self._prune_expired(self._read_ledger(), now)

        exp = now + self._ttl_seconds
        nonce = secrets.token_urlsafe(24)
        ledger[nonce] = exp
        self._write_ledger(ledger)

        payload_dict = {
            "uid": safe_uid,
            "nonce": nonce,
            "exp": exp,
            "origin": origin[:256],
        }
        payload_bytes = json.dumps(payload_dict, separators=(",", ":")).encode("utf-8")
        payload_b64 = base64.urlsafe_b64encode(payload_bytes).decode("ascii").rstrip("=")
        sig = hmac.new(self._secret, payload_b64.encode("ascii"), hashlib.sha256).hexdigest()
        return f"{payload_b64}.{sig}"

    def verify_and_consume(self, state: str) -> dict[str, Any]:
        if not state or "." not in state:
            raise OAuthStateError("Missing or malformed OAuth state parameter.")

        payload_b64, provided_sig = state.rsplit(".", 1)
        expected_sig = hmac.new(self._secret, payload_b64.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(provided_sig, expected_sig):
            raise OAuthStateError("Invalid OAuth state signature.")

        padded = payload_b64 + "=" * (-len(payload_b64) % 4)
        try:
            payload = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        except Exception as exc:
            raise OAuthStateError("Corrupted OAuth state payload.") from exc

        uid = assert_safe_id(str(payload.get("uid", "")), "uid")
        nonce = str(payload.get("nonce", ""))
        exp = int(payload.get("exp", 0))
        now = int(time.time())
        ledger = self._prune_expired(self._read_ledger(), now)

        if exp < now:
            ledger.pop(nonce, None)
            self._write_ledger(ledger)
            raise OAuthStateError("OAuth state has expired. Please restart authorization.")

        stored_exp = ledger.pop(nonce, None)
        self._write_ledger(ledger)
        if stored_exp is None:
            raise OAuthStateError("OAuth state nonce is unknown or has already been consumed.")

        return {
            "uid": uid,
            "origin": str(payload.get("origin", "")),
        }


class EncryptedYouTubeTokenStore:
    """
    Server-side encrypted storage for YouTube OAuth tokens.
    Refresh tokens are always encrypted at rest and never exposed to client JavaScript.
    """

    def __init__(self, base_dir: Path | None = None) -> None:
        root = base_dir or Path(os.getenv("TOKEN_STORE_DIR", "./data/youtube_tokens"))
        self._root = root.resolve()
        self._root.mkdir(parents=True, exist_ok=True)

    def _user_file(self, uid: str) -> Path:
        safe_uid = assert_safe_id(uid, "uid")
        target = (self._root / f"{safe_uid}.enc.json").resolve()
        if self._root not in target.parents:
            raise ValueError("Path traversal rejected.")
        return target

    def save_connection(
        self,
        uid: str,
        access_token: str,
        refresh_token: str | None,
        expires_in: int,
        scope: str,
        channel: dict[str, Any],
    ) -> dict[str, Any]:
        crypto = TokenEncryptionService()
        target = self._user_file(uid)

        existing_refresh_enc: str | None = None
        if target.exists():
            try:
                existing_data = json.loads(target.read_text(encoding="utf-8"))
                existing_refresh_enc = existing_data.get("encrypted_refresh_token")
            except Exception:
                existing_refresh_enc = None

        if refresh_token:
            encrypted_refresh = crypto.encrypt(refresh_token)
        elif existing_refresh_enc:
            # Verify existing encrypted refresh token is readable with current key
            crypto.decrypt(existing_refresh_enc)
            encrypted_refresh = existing_refresh_enc
        else:
            raise OAuthExchangeError(
                "Google did not return a refresh_token. Revoke prior app access in Google Account "
                "permissions or re-authorize with prompt=consent."
            )

        record = {
            "uid": assert_safe_id(uid, "uid"),
            "encrypted_access_token": crypto.encrypt(access_token),
            "encrypted_refresh_token": encrypted_refresh,
            "expires_at": int(time.time()) + max(60, int(expires_in)),
            "scope": scope,
            "status": "connected",
            "channel": channel,
            "updated_at": int(time.time()),
        }
        target.write_text(json.dumps(record, indent=2), encoding="utf-8")
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
        return self.get_public_status(uid)

    def get_public_status(self, uid: str) -> dict[str, Any]:
        target = self._user_file(uid)
        if not target.exists():
            return {
                "connected": False,
                "status": "disconnected",
                "channel": None,
                "hasRefreshToken": False,
            }

        data = json.loads(target.read_text(encoding="utf-8"))
        return {
            "connected": data.get("status") == "connected",
            "status": data.get("status", "disconnected"),
            "channel": data.get("channel"),
            "hasRefreshToken": bool(data.get("encrypted_refresh_token")),
            "expiresAt": data.get("expires_at"),
            "scope": data.get("scope", ""),
            "updatedAt": data.get("updated_at"),
        }

    def get_decrypted_tokens(self, uid: str) -> dict[str, Any] | None:
        target = self._user_file(uid)
        if not target.exists():
            return None
        crypto = TokenEncryptionService()
        data = json.loads(target.read_text(encoding="utf-8"))
        return {
            "access_token": crypto.decrypt(data["encrypted_access_token"]),
            "refresh_token": crypto.decrypt(data["encrypted_refresh_token"]),
            "expires_at": int(data.get("expires_at", 0)),
            "status": data.get("status", "disconnected"),
            "channel": data.get("channel"),
        }

    def mark_token_expired(self, uid: str) -> None:
        target = self._user_file(uid)
        if not target.exists():
            return
        data = json.loads(target.read_text(encoding="utf-8"))
        data["status"] = "token_expired"
        data["updated_at"] = int(time.time())
        target.write_text(json.dumps(data, indent=2), encoding="utf-8")

    def delete_connection(self, uid: str) -> None:
        target = self._user_file(uid)
        target.unlink(missing_ok=True)


state_manager = OAuthStateManager()
token_store = EncryptedYouTubeTokenStore()


def build_youtube_authorization_url(uid: str, origin: str = "") -> tuple[str, str]:
    client_id, _ = get_oauth_client_credentials()
    # Ensure encryption key is configured before starting OAuth flow
    TokenEncryptionService()

    redirect_uri = get_youtube_redirect_uri()
    state = state_manager.create_state(uid=uid, origin=origin)
    params = {
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(YOUTUBE_SCOPES),
        "access_type": "offline",
        "include_granted_scopes": "true",
        "prompt": "consent",
        "state": state,
    }
    return f"{GOOGLE_AUTH_URL}?{urlencode(params)}", redirect_uri


async def exchange_code_and_connect(code: str, state: str) -> dict[str, Any]:
    state_info = state_manager.verify_and_consume(state)
    uid = state_info["uid"]
    client_id, client_secret = get_oauth_client_credentials()
    redirect_uri = get_youtube_redirect_uri()

    async with httpx.AsyncClient(timeout=20.0) as client:
        token_resp = await client.post(
            GOOGLE_TOKEN_URL,
            data={
                "code": code,
                "client_id": client_id,
                "client_secret": client_secret,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
            },
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )

        token_payload = token_resp.json()
        if token_resp.status_code != 200 or "access_token" not in token_payload:
            err_code = token_payload.get("error", "token_exchange_failed")
            err_desc = token_payload.get("error_description", "Failed to exchange OAuth authorization code.")
            raise OAuthExchangeError(f"{err_code}: {err_desc}")

        access_token = str(token_payload["access_token"])
        refresh_token = token_payload.get("refresh_token")
        expires_in = int(token_payload.get("expires_in", 3600))
        scope = str(token_payload.get("scope", " ".join(YOUTUBE_SCOPES)))

        channel_resp = await client.get(
            YOUTUBE_CHANNELS_URL,
            params={"part": "snippet,statistics", "mine": "true"},
            headers={"Authorization": f"Bearer {access_token}"},
        )
        channel_payload = channel_resp.json()
        if channel_resp.status_code != 200:
            api_err = channel_payload.get("error", {}).get("message", "Unable to query YouTube Data API v3.")
            raise OAuthExchangeError(f"YouTube API error: {api_err}")

        items = channel_payload.get("items", [])
        if not items:
            raise OAuthExchangeError(
                "No YouTube channel was found on the authorized Google account."
            )

        ch = items[0]
        snippet = ch.get("snippet", {})
        stats = ch.get("statistics", {})
        thumbs = snippet.get("thumbnails", {})
        thumb_url = (
            thumbs.get("high", {}).get("url")
            or thumbs.get("medium", {}).get("url")
            or thumbs.get("default", {}).get("url")
            or ""
        )

        channel_summary = {
            "channelId": ch.get("id", ""),
            "channelTitle": snippet.get("title", "YouTube Channel"),
            "channelHandle": snippet.get("customUrl", ""),
            "thumbnailUrl": thumb_url,
            "subscriberCount": int(stats.get("subscriberCount", 0)) if not stats.get("hiddenSubscriberCount") else None,
        }

    status = token_store.save_connection(
        uid=uid,
        access_token=access_token,
        refresh_token=str(refresh_token) if refresh_token else None,
        expires_in=expires_in,
        scope=scope,
        channel=channel_summary,
    )
    return {
        "uid": uid,
        "origin": state_info.get("origin", ""),
        "status": status,
    }


async def refresh_user_access_token(uid: str) -> dict[str, Any]:
    tokens = token_store.get_decrypted_tokens(uid)
    if not tokens:
        raise OAuthExchangeError("No connected YouTube account found for this user.")

    client_id, client_secret = get_oauth_client_credentials()
    async with httpx.AsyncClient(timeout=20.0) as client:
        resp = await client.post(
            GOOGLE_TOKEN_URL,
            data={
                "client_id": client_id,
                "client_secret": client_secret,
                "refresh_token": tokens["refresh_token"],
                "grant_type": "refresh_token",
            },
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        payload = resp.json()
        if resp.status_code != 200 or "access_token" not in payload:
            err_code = payload.get("error", "refresh_failed")
            if err_code == "invalid_grant":
                token_store.mark_token_expired(uid)
            err_desc = payload.get("error_description", "Failed to refresh YouTube access token.")
            raise OAuthExchangeError(f"{err_code}: {err_desc}")

        return token_store.save_connection(
            uid=uid,
            access_token=str(payload["access_token"]),
            refresh_token=payload.get("refresh_token"),
            expires_in=int(payload.get("expires_in", 3600)),
            scope=str(payload.get("scope", " ".join(YOUTUBE_SCOPES))),
            channel=tokens["channel"] or {},
        )


async def revoke_and_disconnect_youtube(uid: str) -> None:
    tokens = token_store.get_decrypted_tokens(uid)
    if tokens:
        token_to_revoke = tokens.get("refresh_token") or tokens.get("access_token")
        if token_to_revoke:
            async with httpx.AsyncClient(timeout=10.0) as client:
                try:
                    await client.post(
                        GOOGLE_REVOKE_URL,
                        params={"token": token_to_revoke},
                        headers={"Content-Type": "application/x-www-form-urlencoded"},
                    )
                except httpx.HTTPError:
                    pass
    token_store.delete_connection(uid)
