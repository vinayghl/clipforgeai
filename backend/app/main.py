import json
import os
from pathlib import Path
import firebase_admin
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.highlights import router as highlights_router
from app.api.videos import router as videos_router
from app.api.youtube import router as youtube_router

config_path = Path(__file__).resolve().parents[2] / "firebase-applet-config.json"
project_id = os.getenv("FIREBASE_PROJECT_ID", "").strip()
if not project_id and config_path.exists():
    project_id = json.loads(config_path.read_text()).get("projectId", project_id)

if project_id and not firebase_admin._apps:
    firebase_admin.initialize_app(options={"projectId": project_id})


def _resolve_cors_origins() -> list[str]:
    origins: list[str] = []
    app_url = os.getenv("APP_URL", "").strip()
    if app_url and app_url != "MY_APP_URL":
        origins.append(app_url.rstrip("/"))
    extra = os.getenv("CORS_ORIGINS", "").strip()
    for part in extra.split(","):
        cleaned = part.strip().rstrip("/")
        if cleaned and cleaned not in origins:
            origins.append(cleaned)
    if os.getenv("NODE_ENV", "development") != "production" and not origins:
        origins.append("http://localhost:3000")
    return origins


app = FastAPI(title="CLIPFORGE AI Backend", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=_resolve_cors_origins(),
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Range"],
)

app.include_router(videos_router)
app.include_router(highlights_router)
app.include_router(youtube_router)


@app.get("/api/health")
def health():
    return {"ok": True, "service": "clipforge-fastapi"}
