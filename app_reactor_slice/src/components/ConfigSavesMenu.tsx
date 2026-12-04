import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button, Form } from "react-bootstrap";
import { useTranslation } from "../i18n/LanguageProvider";

type Props = {
  names: readonly string[];
  current: string | null;
  onSelect: (name: string) => void;
  onRename: (from: string, to: string) => Promise<string | null>;
  onDelete: (name: string) => Promise<string | null>;
  onCreate: () => void;
};

/** Current save name. Opens the list of saves, with rename and a two-step delete. */
function ConfigSavesMenu({ names, current, onSelect, onRename, onDelete, onCreate }: Props) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) return;
    setRenaming(null);
    setPendingDelete(null);
    setActionError(null);
    setDraft("");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!pendingDelete) return;
    cancelDeleteRef.current?.focus();
  }, [pendingDelete]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu) return;
    menu.style.right = "0";
    menu.style.left = "auto";
    if (menu.getBoundingClientRect().left < 8) {
      menu.style.right = "auto";
      menu.style.left = "0";
    }
  }, [open, renaming, pendingDelete, names]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (menuRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const label = current ?? t("config.unsaved");

  const startRename = (name: string) => {
    if (busy) return;
    setPendingDelete(null);
    setActionError(null);
    setDraft(name);
    setRenaming(name);
  };

  const armDelete = (name: string) => {
    if (busy) return;
    setRenaming(null);
    setActionError(null);
    setPendingDelete(name);
  };

  const submitRename = async (from: string) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    const error = await onRename(from, draft);
    setBusy(false);
    if (error) {
      setActionError(error);
      return;
    }
    setRenaming(null);
  };

  const confirmDelete = async (name: string) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    const error = await onDelete(name);
    setBusy(false);
    if (error) {
      setActionError(error);
      return;
    }
    setPendingDelete(null);
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (renaming) {
        setRenaming(null);
        setActionError(null);
        return;
      }
      if (pendingDelete) {
        setPendingDelete(null);
        setActionError(null);
        return;
      }
      setOpen(false);
      toggleRef.current?.focus();
      return;
    }
    if ((event.target as HTMLElement).closest("input, textarea")) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>(".config-saves-pick") ?? []);
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (index === -1) {
      const preferred =
        items.find((item) => item.getAttribute("aria-current") === "true") ??
        (event.key === "ArrowDown" ? items[0] : items[items.length - 1]);
      preferred.focus();
      return;
    }
    const next = items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
    next.focus();
  };

  return (
    <div className="config-saves" ref={rootRef}>
      <Button
        ref={toggleRef}
        type="button"
        size="sm"
        variant="link"
        className={`config-save-name${open ? " is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="config-saves-menu"
        title={t("config.saves")}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={current ? "config-save-name-label" : "config-save-name-label is-unsaved"}>{label}</span>
        <span className="config-save-name-caret" aria-hidden="true" />
      </Button>
      {open && (
        <div
          id="config-saves-menu"
          ref={menuRef}
          className="config-saves-menu"
          role="menu"
          aria-label={t("config.saves")}
          tabIndex={-1}
          onKeyDown={onMenuKeyDown}
        >
          {names.length === 0 && <div className="config-saves-empty">{t("config.noSaves")}</div>}
          {names.map((name) => {
            const selected = name === current;
            if (renaming === name) {
              return (
                <form
                  key={name}
                  className="config-saves-rename"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitRename(name);
                  }}
                >
                  <Form.Control
                    size="sm"
                    value={draft}
                    aria-label={t("config.name")}
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    onChange={(event) => setDraft(event.target.value)}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  {actionError && <div className="config-saves-error">{actionError}</div>}
                  <div className="config-saves-confirm-actions">
                    <Button type="submit" size="sm" variant="primary" disabled={busy}>
                      {t("config.rename")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline-secondary"
                      disabled={busy}
                      onClick={() => {
                        setRenaming(null);
                        setActionError(null);
                      }}
                    >
                      {t("common.cancel")}
                    </Button>
                  </div>
                </form>
              );
            }
            return (
              <div
                key={name}
                className={`config-saves-item${selected && pendingDelete !== name ? " is-current" : ""}${
                  pendingDelete === name ? " is-pending" : ""
                }`}
              >
                <div className="config-saves-row">
                  <button
                    type="button"
                    className="config-saves-pick"
                    role="menuitem"
                    title={name}
                    aria-current={selected ? "true" : undefined}
                    onClick={() => {
                      if (busy) return;
                      onSelect(name);
                      setOpen(false);
                    }}
                  >
                    <span className="config-saves-mark" aria-hidden="true">
                      {selected ? "✓" : ""}
                    </span>
                    <span className="config-saves-label">{name}</span>
                    {selected && <span className="visually-hidden">{t("config.currentSave")}</span>}
                  </button>
                  {pendingDelete !== name && (
                    <div className="config-saves-actions">
                      <button
                        type="button"
                        className="config-saves-action"
                        aria-label={t("config.renameNamed", { name })}
                        disabled={busy}
                        onClick={() => startRename(name)}
                      >
                        {t("config.rename")}
                      </button>
                      <button
                        type="button"
                        className="config-saves-action config-saves-action-delete"
                        aria-label={t("config.deleteNamed", { name })}
                        disabled={busy}
                        onClick={() => armDelete(name)}
                      >
                        {t("config.delete")}
                      </button>
                    </div>
                  )}
                </div>
                {pendingDelete === name && (
                  <div className="config-saves-confirm">
                    <p className="config-saves-confirm-text">{t("config.confirmDelete", { name })}</p>
                    {actionError && <div className="config-saves-error">{actionError}</div>}
                    <div className="config-saves-confirm-actions">
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => void confirmDelete(name)}
                      >
                        {t("config.delete")}
                      </Button>
                      <Button
                        ref={cancelDeleteRef}
                        type="button"
                        size="sm"
                        variant="outline-secondary"
                        disabled={busy}
                        onClick={() => {
                          setPendingDelete(null);
                          setActionError(null);
                        }}
                      >
                        {t("common.cancel")}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          <button
            type="button"
            className="config-saves-new"
            role="menuitem"
            title={t("config.createHint")}
            disabled={busy}
            onClick={() => {
              setOpen(false);
              onCreate();
            }}
          >
            <span aria-hidden="true">+</span>
            {t("config.new")}
          </button>
        </div>
      )}
    </div>
  );
}

export default ConfigSavesMenu;
