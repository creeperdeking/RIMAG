import { useState, type FormEvent } from "react";
import { Alert, Button, Form } from "react-bootstrap";
import { useTranslation } from "../i18n/LanguageProvider";

type Props = {
  onLoggedIn: (username: string) => void;
};

function LoginScreen({ onLoggedIn }: Props) {
  const { t, language, setLanguage } = useTranslation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const body = (await response.json().catch(() => ({}))) as { username?: string; error?: string };
      if (!response.ok || !body.username) {
        setError(t(body.error === "limited" ? "auth.limited" : "auth.failed"));
        return;
      }
      onLoggedIn(body.username);
    } catch {
      setError(t("auth.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-screen">
      <Button
        size="sm"
        variant="outline-secondary"
        className="login-language"
        aria-label={t(language === "en" ? "common.switchFrench" : "common.switchEnglish")}
        onClick={() => setLanguage(language === "en" ? "fr" : "en")}
      >
        <span lang={language === "en" ? "fr" : "en"}>{language === "en" ? "Français" : "English"}</span>
      </Button>
      <form className="login-card" onSubmit={(event) => void submit(event)}>
        <h1 className="h5 mb-3">{t("common.siteTitle")}</h1>
        <Form.Group className="mb-2" controlId="login-username">
          <Form.Label className="small mb-1">{t("auth.username")}</Form.Label>
          <Form.Control
            value={username}
            autoComplete="username"
            autoFocus
            spellCheck={false}
            disabled={busy}
            onChange={(event) => setUsername(event.target.value)}
          />
        </Form.Group>
        <Form.Group className="mb-3" controlId="login-password">
          <Form.Label className="small mb-1">{t("auth.password")}</Form.Label>
          <Form.Control
            type="password"
            value={password}
            autoComplete="current-password"
            disabled={busy}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Form.Group>
        {error && (
          <Alert variant="danger" className="py-2 px-3 small">
            {error}
          </Alert>
        )}
        <Button type="submit" variant="primary" disabled={busy || !username.trim() || !password}>
          {busy ? t("auth.loggingIn") : t("auth.login")}
        </Button>
      </form>
    </div>
  );
}

export default LoginScreen;
