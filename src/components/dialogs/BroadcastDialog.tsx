import { RadioTower, X } from "lucide-react";
import { useState } from "react";
import { clampCloseConfirmFrame, frameStyle, useDialogFrame } from "../../app/dialogFrame";
import type { DialogFrame } from "../../app/dialogFrame";
import { useEscapeLayer } from "../../app/escapeLayers";
import type { BroadcastScope } from "../../app/appOptions";
import { getSessionTitle } from "../../app/sessionModel";
import { EnvironmentBadge, useEnvironments } from "../common/environments";
import type { Session } from "../palette/types";

type BroadcastDialogProps = {
  /** Connected sessions the broadcast may include (Options > Terminal > Broadcast sends to). */
  candidates: Session[];
  /** The session the user is in: always part of the broadcast. */
  sourceId: string;
  scope: BroadcastScope;
  onStart(sessionIds: string[]): void;
  onCancel(): void;
};

function createBroadcastFrame(): DialogFrame {
  const width = Math.min(500, Math.max(360, window.innerWidth - 32));
  const height = 380;
  return {
    x: Math.max(16, Math.round((window.innerWidth - width) / 2)),
    y: Math.max(48, Math.round((window.innerHeight - height) / 2)),
    width,
    height,
  };
}

/**
 * Starts a broadcast: what is typed (or pasted) in one of the chosen sessions goes to all of them.
 * Every candidate is ticked at first; sessions of an environment with a warning banner (Production)
 * need an extra confirmation.
 */
export default function BroadcastDialog({ candidates, sourceId, scope, onStart, onCancel }: BroadcastDialogProps) {
  useEscapeLayer(onCancel);
  const { frame, onHeaderPointerDown } = useDialogFrame(createBroadcastFrame, clampCloseConfirmFrame);
  const environments = useEnvironments();
  const [chosen, setChosen] = useState(() => new Set(candidates.map((session) => session.id)));
  const [productionConfirmed, setProductionConfirmed] = useState(false);

  const isWarned = (session: Session) => Boolean(environments.find((environment) => environment.id === session.host.environmentId)?.warn);
  const chosenSessions = candidates.filter((session) => chosen.has(session.id));
  const warnedSessions = chosenSessions.filter(isWarned);
  const warnedNames = [...new Set(warnedSessions.map((session) => environments.find((environment) => environment.id === session.host.environmentId)?.name ?? ""))].filter(Boolean);
  const canStart = chosenSessions.length >= 2 && (warnedSessions.length === 0 || productionConfirmed);

  const toggle = (sessionId: string) => {
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      return next;
    });
  };

  return (
    <section className="md-overlay" aria-label="Start broadcast">
      <form
        className="md-dialog bc-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="broadcast-title"
        style={frameStyle(frame)}
        onSubmit={(event) => {
          event.preventDefault();
          if (canStart) {
            onStart(chosenSessions.map((session) => session.id));
          }
        }}
      >
        <header className="md-header" onPointerDown={onHeaderPointerDown}>
          <span className="md-icon md-icon-danger" aria-hidden="true">
            <RadioTower size={18} />
          </span>
          <div className="md-title">
            <h2 id="broadcast-title">Broadcast input</h2>
            <p>What you type or paste in one of these sessions is sent to all of them.</p>
          </div>
          <button type="button" className="md-close" aria-label="Close" onClick={onCancel}>
            <X size={16} />
          </button>
        </header>
        <div className="md-body">
          {candidates.length < 2 ? (
            <p className="md-text">
              {scope === "panes"
                ? "This tab has no other connected pane. Split it (tab menu > Split Right / Split Down), or let broadcast reach every open tab: Options > Terminal > Broadcast sends to."
                : "There is no other connected session to send to."}
            </p>
          ) : (
            <>
              <p className="md-text bc-scope">
                {scope === "panes" ? "Panes of this tab" : "All open sessions"}
                <span> - change in Options &gt; Terminal</span>
              </p>
              <ul className="bc-list">
                {candidates.map((session) => (
                  <li key={session.id}>
                    <label className={"md-check bc-item" + (isWarned(session) ? " bc-item-warn" : "")}>
                      <input
                        type="checkbox"
                        checked={chosen.has(session.id)}
                        disabled={session.id === sourceId}
                        onChange={() => toggle(session.id)}
                      />
                      <span className="bc-item-name">{getSessionTitle(session)}</span>
                      <span className="bc-item-host">{session.host.username ? `${session.host.username}@` : ""}{session.host.hostname}</span>
                      {session.id === sourceId && <span className="bc-item-you">current</span>}
                      <EnvironmentBadge environmentId={session.host.environmentId} />
                    </label>
                  </li>
                ))}
              </ul>
              {warnedSessions.length > 0 && (
                <div className="md-alert bc-warn">
                  <label className="md-check">
                    <input type="checkbox" checked={productionConfirmed} onChange={(event) => setProductionConfirmed(event.target.checked)} />
                    <span>
                      {warnedSessions.length} of the chosen sessions {warnedSessions.length === 1 ? "is" : "are"} {warnedNames.join(" / ") || "Production"}.
                      {" "}Every key goes to {warnedSessions.length === 1 ? "it" : "them"} as well - I understand.
                    </span>
                  </label>
                </div>
              )}
            </>
          )}
        </div>
        <div className="md-actions">
          <span className="md-actions-start md-actions-note">
            {candidates.length >= 2 && `${chosenSessions.length} session${chosenSessions.length === 1 ? "" : "s"}`}
          </span>
          <button type="button" className="sh-btn sh-btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="sh-btn sh-btn-danger" autoFocus disabled={!canStart}>Start broadcast</button>
        </div>
      </form>
    </section>
  );
}
