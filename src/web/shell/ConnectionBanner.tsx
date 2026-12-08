import { useEffect, useState } from 'react';
import { useEventStreamState } from '../lib/events.ts';
import { useApp } from '../state/app.tsx';

/** Shown while the event stream to the server is down; disappears by itself when it reconnects. */
export function ConnectionBanner() {
  const stream = useEventStreamState();
  const { loadError, project } = useApp();
  const [grace, setGrace] = useState(false);
  const down = stream === 'connecting' && (Boolean(project) || Boolean(loadError));

  // A reload or short hiccup should not flash the banner.
  useEffect(() => {
    if (!down) {
      setGrace(false);
      return;
    }
    const timer = window.setTimeout(() => setGrace(true), 800);
    return () => window.clearTimeout(timer);
  }, [down]);

  if (!down || !grace) return null;
  return (
    <div className="connection-banner" role="alert" data-testid="connection-banner">
      <span className="connection-banner-dot" aria-hidden="true" />
      Verbindung zum Server verloren — wird neu verbunden. Eingaben im Dokument bleiben erhalten und werden nachgereicht.
    </div>
  );
}
