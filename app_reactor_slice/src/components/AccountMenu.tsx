import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, Form } from "react-bootstrap";
import { useTranslation } from "../i18n/LanguageProvider";

type Props = {
  username: string;
  onLogout: () => void;
};

function AccountMenu({ username, onLogout }: Props) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) return;
    setCurrentPassword("");
    setNextPassword("");
    setConfirmPassword("");
    setError(null);
    setNotice(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setNotice(null);
    if (!nextPassword.trim()) {
      setError(t("auth.passwordEmpty"));
      return;
    }
    if (nextPassword !== confirmPassword) {
      setError(t("auth.passwordMismatch"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword: nextPassword }),
      });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        if (response.status === 401) {
          onLogout();
          return;
        }
        setError(
          t(
            body.error === "wrong"
              ? "auth.passwordWrong"
              : body.error === "long"
                ? "auth.passwordLong"
                : "auth.passwordEmpty",
          ),
        );
        return;
      }
      setCurrentPassword("");
      setNextPassword("");
      setConfirmPassword("");
      setNotice(t("auth.passwordChanged"));
    } catch {
      setError(t("auth.passwordWrong"));
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      onLogout();
    }
  };

  return (
    <div className="account-menu" ref={rootRef}>
      <Button
        type="button"
        size="sm"
        variant="link"
        className={`account-menu-name${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="account-menu-panel"
        title={t("auth.account")}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="account-menu-label">{username}</span>
        <span className="config-save-name-caret" aria-hidden="true" />
      </Button>
      {open && (
        <div id="account-menu-panel" className="account-menu-panel" role="dialog" aria-label={t("auth.account")}>
          <form onSubmit={(event) => void submit(event)}>
            <div className="account-menu-heading">{t("auth.changePassword")}</div>
            <Form.Group className="mb-2" controlId="account-current-password">
              <Form.Label className="small mb-1">{t("auth.currentPassword")}</Form.Label>
              <Form.Control
                size="sm"
                type="password"
                value={currentPassword}
                autoComplete="current-password"
                disabled={busy}
                onChange={(event) => setCurrentPassword(event.target.value)}
              />
            </Form.Group>
            <Form.Group className="mb-2" controlId="account-new-password">
              <Form.Label className="small mb-1">{t("auth.newPassword")}</Form.Label>
              <Form.Control
                size="sm"
                type="password"
                value={nextPassword}
                autoComplete="new-password"
                disabled={busy}
                onChange={(event) => setNextPassword(event.target.value)}
              />
            </Form.Group>
            <Form.Group className="mb-2" controlId="account-confirm-password">
              <Form.Label className="small mb-1">{t("auth.confirmPassword")}</Form.Label>
              <Form.Control
                size="sm"
                type="password"
                value={confirmPassword}
                autoComplete="new-password"
                disabled={busy}
                onChange={(event) => setConfirmPassword(event.target.value)}
              />
            </Form.Group>
            {error && <div className="account-menu-error">{error}</div>}
            {notice && <div className="account-menu-ok">{notice}</div>}
            <Button type="submit" size="sm" variant="primary" disabled={busy}>
              {t("auth.changePassword")}
            </Button>
          </form>
          <button type="button" className="account-menu-logout" disabled={busy} onClick={() => void logout()}>
            {t("auth.logout")}
          </button>
        </div>
      )}
    </div>
  );
}

export default AccountMenu;
