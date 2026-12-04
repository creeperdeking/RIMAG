import { useTranslation } from "../i18n/LanguageProvider";
import React, { useEffect, useId, useRef, useState } from "react";
import { Form, OverlayTrigger, Tooltip } from "react-bootstrap";

function InfoIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="8" cy="5" r="1" fill="currentColor" />
      <path d="M8 7.2v4.3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function InfoTip({
  text,
  label,
  panel = false,
  align = "start",
}: {
  text: React.ReactNode;
  label?: string;
  /** Long copy: a panel under the icon, open on hover, keyboard focus, or tap. */
  panel?: boolean;
  /** Place the panel against the icon's right edge. */
  align?: "start" | "end";
}) {
  const { t } = useTranslation();
  const description = label ?? t("common.info");
  const tipId = useId();
  const rootRef = useRef<HTMLSpanElement>(null);
  const [pinned, setPinned] = useState(false);

  useEffect(() => {
    if (!panel || !pinned) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setPinned(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [panel, pinned]);

  if (panel) {
    return (
      <span ref={rootRef} className={`simulation-info-hover${pinned ? " is-pinned" : ""}${align === "end" ? " is-end" : ""}`}>
        <button
          type="button"
          className="simulation-info-btn"
          aria-label={description}
          aria-expanded={pinned}
          aria-controls={tipId}
          onClick={() => setPinned((open) => !open)}
        >
          <InfoIcon />
        </button>
        <div id={tipId} role="tooltip" className="simulation-info-panel">
          {text}
        </div>
      </span>
    );
  }

  return (
    <OverlayTrigger
      placement="right"
      container={typeof document !== "undefined" ? document.body : undefined}
      overlay={
        <Tooltip id={tipId} className="simulation-info-tooltip">
          {text}
        </Tooltip>
      }
    >
      <button type="button" className="simulation-info-btn" aria-label={description} tabIndex={0}>
        <InfoIcon />
      </button>
    </OverlayTrigger>
  );
}

export function FieldLabel({
  children,
  info,
  className = "small mb-0",
}: {
  children: React.ReactNode;
  info?: React.ReactNode;
  className?: string;
}) {
  return (
    <Form.Label className={`${className} simulation-field-label d-inline-flex align-items-center gap-1`}>
      <span>{children}</span>
      {info != null ? <InfoTip text={info} /> : null}
    </Form.Label>
  );
}
