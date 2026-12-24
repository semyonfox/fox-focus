import { useState } from 'react';
import { connectionSections } from './connection-sections.ts';
import { browserTelemetryAllowed } from './telemetry.ts';
import { setTelemetryAllowed, telemetry } from './web-telemetry.ts';

export function AnonymousUsage() {
  const [allowed, setAllowed] = useState(browserTelemetryAllowed);
  return (
    <section className="anonymous-stats" id="anonymous-usage" aria-labelledby="anonymous-stats-heading">
      <h3 id="anonymous-stats-heading">{connectionSections['anonymous-usage'].title}</h3>
      <p>Self-hosted screen counts and fixed error categories. No visitor tracking or task, email, account, or form content.</p>
      <label><input type="checkbox" checked={telemetry.configured && allowed} disabled={!telemetry.configured} onChange={event => {
        setAllowed(setTelemetryAllowed(event.target.checked));
      }} /> Allow anonymous counts</label>
      <p>{telemetry.configured ? "You can turn this off at any time. Browser privacy signals also disable collection." : "Off until the owner configures self-hosted collection."}</p>
    </section>
  );
}
