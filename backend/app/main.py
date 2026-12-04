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
project_id = os.getenv("FIREBASE_PROJECT_ID", "")
if config_path.exists():
    project_id = json.loads(config_path.read_text()).get("projectId", project_id)

if project_id and not firebase_admin._apps:
    firebase_admin.initialize_app(options={"projectId": project_id})

app = FastAPI(title="CLIPFORGE AI Backend", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[os.getenv("APP_URL", "http://localhost:3000")],
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["Authorization", "Content-Type"],
)

app.include_router(videos_router)
app.include_router(highlights_router)
app.include_router(youtube_router)


@app.get("/api/health")
def health():
    return {"ok": True, "service": "clipforge-fastapi"}
