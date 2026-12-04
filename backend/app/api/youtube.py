import html
import json
import os
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import HTMLResponse

from app.api.videos import get_current_uid
from app.services.token_crypto import TokenEncryptionConfigError, TokenEncryptionService
from app.services.youtube_oauth import (
    OAuthConfigurationError,
    OAuthExchangeError,
    OAuthStateError,
    YOUTUBE_SCOPES,
    build_youtube_authorization_url,
    exchange_code_and_connect,
    get_youtube_redirect_uri,
    refresh_user_access_token,
    revoke_and_disconnect_youtube,
    token_store,
)

router = APIRouter(prefix="/api/youtube", tags=["youtube"])


def _render_oauth_bridge_html(ok: bool, payload: dict, status_code: int = 200) -> HTMLResponse:
    title = "YouTube Connected" if ok else "YouTube Connection Failed"
    heading = "YouTube Channel Connected" if ok else "YouTube Authorization Failed"
    detail = (
        f"Connected channel: {html.escape(str(payload.get('channelTitle', 'YouTube Channel')))}"
        if ok
        else html.escape(str(payload.get("error", "Authorization could not be completed.")))
    )
    safe_json = json.dumps(payload).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    message_type = "YOUTUBE_OAUTH_SUCCESS" if ok else "YOUTUBE_OAUTH_ERROR"

    body = f"""<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>{title} — CLIPFORGE AI</title>
    <style>
      body {{ font-family: system-ui, -apple-system, sans-serif; background: #0b0d10; color: #f1f5f9;
             display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }}
      .card {{ max-width: 440px; width: 100%; background: #12151b; border: 1px solid rgba(255,255,255,0.1);
               border-radius: 8px; padding: 24px; }}
      h1 {{ font-size: 18px; margin: 0 0 8px; }}
      p {{ font-size: 14px; color: #94a3b8; line-height: 1.5; margin: 0 0 16px; }}
      button {{ background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px;
                font-size: 13px; cursor: pointer; }}
    </style>
  </head>
  <body>
    <div class="card">
      <h1>{heading}</h1>
      <p>{detail}</p>
      <button onclick="window.close()">Close Window</button>
    </div>
    <script>
      (function () {{
        var data = {safe_json};
        if (window.opener) {{
          window.opener.postMessage({{ type: "{message_type}", payload: data }}, "*");
          window.close();
        }}
      }})();
    </script>
  </body>
</html>"""
    return HTMLResponse(content=body, status_code=status_code)


@router.get("/auth-url")
def get_youtube_auth_url(request: Request, uid: str = Depends(get_current_uid)):
    try:
        origin = request.headers.get("origin", "")
        auth_url, redirect_uri = build_youtube_authorization_url(uid=uid, origin=origin)
        return {
            "authUrl": auth_url,
            "redirectUri": redirect_uri,
            "scopes": YOUTUBE_SCOPES,
        }
    except (OAuthConfigurationError, TokenEncryptionConfigError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/callback", response_class=HTMLResponse)
async def youtube_oauth_callback(
    code: str | None = Query(default=None),
    state: str | None = Query(default=None),
    error: str | None = Query(default=None),
    error_description: str | None = Query(default=None),
):
    if error:
        msg = error_description or f"Google OAuth returned error: {error}"
        return _render_oauth_bridge_html(False, {"error": msg, "code": error}, status_code=400)

    if not code or not state:
        return _render_oauth_bridge_html(
            False,
            {"error": "Missing required 'code' or 'state' query parameters from Google OAuth."},
            status_code=400,
        )

    try:
        result = await exchange_code_and_connect(code=code, state=state)
        channel = result["status"].get("channel") or {}
        return _render_oauth_bridge_html(
            True,
            {
                "connected": True,
                "channelId": channel.get("channelId"),
                "channelTitle": channel.get("channelTitle"),
                "channelHandle": channel.get("channelHandle"),
                "thumbnailUrl": channel.get("thumbnailUrl"),
            },
            status_code=200,
        )
    except OAuthStateError as exc:
        return _render_oauth_bridge_html(False, {"error": str(exc)}, status_code=400)
    except (OAuthConfigurationError, TokenEncryptionConfigError) as exc:
        return _render_oauth_bridge_html(False, {"error": str(exc)}, status_code=503)
    except OAuthExchangeError as exc:
        return _render_oauth_bridge_html(False, {"error": str(exc)}, status_code=400)


@router.get("/status")
def get_youtube_status(uid: str = Depends(get_current_uid)):
    configured = bool(
        os.getenv("YOUTUBE_CLIENT_ID", "").strip()
        and os.getenv("YOUTUBE_CLIENT_SECRET", "").strip()
        and os.getenv("TOKEN_ENCRYPTION_KEY", "").strip()
    )
    encryption_ready = True
    try:
        TokenEncryptionService()
    except TokenEncryptionConfigError:
        encryption_ready = False

    status = token_store.get_public_status(uid)
    return {
        **status,
        "configured": configured and encryption_ready,
        "redirectUri": get_youtube_redirect_uri(),
    }


@router.post("/refresh")
async def refresh_youtube_token(uid: str = Depends(get_current_uid)):
    try:
        status = await refresh_user_access_token(uid)
        return status
    except (OAuthConfigurationError, TokenEncryptionConfigError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except OAuthExchangeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/disconnect")
async def disconnect_youtube_account(uid: str = Depends(get_current_uid)):
    await revoke_and_disconnect_youtube(uid)
    return {"connected": False, "status": "disconnected"}
