import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthGate } from './components/AuthGate';
import { AuthProvider, StudioErrorBoundary, useAuth } from './hooks/useAuth';
import { StudioDataProvider } from './hooks/useStudioData';
import { StudioLayout } from './layouts/StudioLayout';
import { DashboardPage } from './pages/DashboardPage';
import { ProcessingPage } from './pages/ProcessingPage';
import { SettingsPage } from './pages/SettingsPage';
import { MyClipsPage } from './pages/MyClipsPage';
import { ClipEditorPage } from './pages/ClipEditorPage';
import { MusicLibraryPage } from './pages/MusicLibraryPage';
import { PublishingSchedulerPage } from './pages/PublishingSchedulerPage';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { YouTubeManagerPage } from './pages/YouTubeManagerPage';
import { VideoLibraryPage } from './pages/VideoLibraryPage';
import { VideoUploadPage } from './pages/VideoUploadPage';

function StudioRoutes() {
  const { user, authReady } = useAuth();

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#0B0D10] text-slate-300 flex items-center justify-center">
        <p className="text-sm">Initializing CLIPFORGE AI studio...</p>
      </div>
    );
  }

  if (!user) {
    return <AuthGate />;
  }

  return (
    <StudioDataProvider>
      <StudioLayout>
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/upload" element={<VideoUploadPage />} />
          <Route path="/library" element={<VideoLibraryPage />} />
          <Route path="/processing" element={<ProcessingPage />} />
          <Route path="/clips" element={<MyClipsPage />} />
          <Route path="/editor" element={<ClipEditorPage />} />
          <Route path="/editor/:clipId" element={<ClipEditorPage />} />
          <Route path="/scheduler" element={<PublishingSchedulerPage />} />
          <Route path="/youtube" element={<YouTubeManagerPage />} />
          <Route path="/analytics" element={<AnalyticsPage />} />
          <Route path="/music" element={<MusicLibraryPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </StudioLayout>
    </StudioDataProvider>
  );
}

export default function App() {
  return (
    <StudioErrorBoundary>
      <AuthProvider>
        <BrowserRouter>
          <StudioRoutes />
        </BrowserRouter>
      </AuthProvider>
    </StudioErrorBoundary>
  );
}
