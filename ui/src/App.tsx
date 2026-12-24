import { useCallback, useEffect, useRef, useState } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { BookOpen, Factory, RefreshCw, Workflow, Users } from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from './components/ui/alert';
import { Button } from './components/ui/button';
import { fetchConfig, fetchStatus } from './lib/api';
import { formatDateTime } from './lib/format';
import type { StatusSnapshot, UiConfig } from './lib/types';
import FlowPage from './pages/FlowPage';
import LessonsPage from './pages/LessonsPage';
import MembersPage from './pages/MembersPage';

const STATUS_POLL_INTERVAL_MS = 60000;

function navLinkClass({ isActive }: { isActive: boolean }) {
  return [
    'inline-flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
    isActive
      ? 'bg-primary text-primary-foreground'
      : 'text-muted-foreground hover:bg-muted hover:text-foreground',
  ].join(' ');
}

export default function App() {
  const [config, setConfig] = useState<UiConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [configError, setConfigError] = useState<string | null>(null);

  const [status, setStatus] = useState<StatusSnapshot | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [refreshing, setRefreshing] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const statusInFlight = useRef(false);
  const configInFlight = useRef(false);
  const mounted = useRef(true);

  const loadConfig = useCallback(async () => {
    if (configInFlight.current) return;
    configInFlight.current = true;
    try {
      const next = await fetchConfig();
      if (!mounted.current) return;
      setConfig(next);
      setConfigError(null);
    } catch (error) {
      if (!mounted.current) return;
      setConfigError(error instanceof Error ? error.message : String(error));
    } finally {
      configInFlight.current = false;
      if (mounted.current) setConfigLoading(false);
    }
  }, []);

  const loadStatus = useCallback(async () => {
    if (statusInFlight.current) return;
    statusInFlight.current = true;
    try {
      const next = await fetchStatus();
      if (!mounted.current) return;
      setStatus(next);
      setStatusError(null);
    } catch (error) {
      if (!mounted.current) return;
      setStatusError(error instanceof Error ? error.message : String(error));
    } finally {
      statusInFlight.current = false;
      if (mounted.current) setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void loadConfig();
    void loadStatus();
    const timer = window.setInterval(() => {
      void loadStatus();
      void loadConfig();
    }, STATUS_POLL_INTERVAL_MS);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, [loadConfig, loadStatus]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshToken((value) => value + 1);
    try {
      await Promise.all([loadConfig(), loadStatus()]);
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  }, [loadConfig, loadStatus]);

  const lastUpdated = status?.lastUpdated || status?.poll?.lastCompletedAt || null;

  return (
    <div className="min-h-screen bg-muted/20">
      <header className="sticky top-0 z-20 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/85">
        <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-3 sm:px-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Factory className="h-6 w-6 text-primary" aria-hidden="true" />
              <div>
                <p className="text-sm font-semibold leading-tight">Local Agent Factory</p>
                <p className="text-xs text-muted-foreground">Local dashboard</p>
              </div>
            </div>
            <nav aria-label="Main navigation" className="flex items-center gap-1">
              <NavLink to="/" end className={navLinkClass}>
                <Workflow className="h-4 w-4" aria-hidden="true" />
                Flow
              </NavLink>
              <NavLink to="/members" className={navLinkClass}>
                <Users className="h-4 w-4" aria-hidden="true" />
                Members
              </NavLink>
              <NavLink to="/lessons" className={navLinkClass}>
                <BookOpen className="h-4 w-4" aria-hidden="true" />
                Lessons
              </NavLink>
            </nav>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 lg:justify-end">
            <div className="text-xs text-muted-foreground">
              <div>
                Last updated:{' '}
                <span className="font-medium text-foreground">{formatDateTime(lastUpdated)}</span>
              </div>
              <div>Status and configuration update every 60s. Refresh reloads documents, training and lessons.</div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
              aria-label="Refresh configuration, status, training, lessons and open documents"
            >
              <RefreshCw
                className={refreshing ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'}
                aria-hidden="true"
              />
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 lg:py-8">
        {statusError && !status ? (
          <Alert variant="warning" className="mb-6">
            <AlertTitle>Status endpoint unavailable</AlertTitle>
            <AlertDescription>{statusError}</AlertDescription>
          </Alert>
        ) : null}
        <Routes>
          <Route
            path="/"
            element={
              <FlowPage
                config={config}
                loading={configLoading}
                error={configError}
                onRetry={() => void handleRefresh()}
              />
            }
          />
          <Route
            path="/members"
            element={
              <MembersPage
                config={config}
                status={status}
                configLoading={configLoading}
                statusLoading={statusLoading}
                configError={configError}
                statusError={statusError}
                refreshToken={refreshToken}
                onRefresh={() => void handleRefresh()}
              />
            }
          />
          <Route path="/lessons" element={
            <LessonsPage config={config} error={configError} refreshToken={refreshToken} />
          } />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>

      <footer className="mx-auto max-w-6xl px-4 pb-8 text-xs text-muted-foreground sm:px-6">
        Configuration and flow come from the published deployment snapshot. Run
        .factory/team.sh plan and .factory/team.sh apply for routine team changes. Member
        documents on the Members page are loaded live from each member container.
      </footer>
    </div>
  );
}
