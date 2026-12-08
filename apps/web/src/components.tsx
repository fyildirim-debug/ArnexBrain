import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { copyText } from './clipboard';

export function CopyLine({ value, label }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    // Stay silent if the clipboard is unavailable: do not show "Copied" by mistake
    if (!(await copyText(value))) return;
    setDone(true);
    setTimeout(() => setDone(false), 1600);
  };
  return (
    <div className="copy-line">
      <code title={label}>{value}</code>
      <button type="button" onClick={copy} aria-label={`Copy ${label ?? 'value'}`}>
        {done ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
const focusables = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);

/**
 * Side drawer (modal). On open it takes focus inside, Tab/Shift+Tab cycle within it, Esc closes it;
 * on close, focus returns to the element that opened the drawer.
 */
export function Drawer({ title, kicker, onClose, children }: { title: string; kicker: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  // onClose is an inline arrow function in most places: the effect must not re-run on every render and steal focus
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const el = ref.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab' || !el) return;
      const items = focusables(el);
      const active = document.activeElement;
      if (!items.length) {
        e.preventDefault();
        el.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && (active === first || active === el || !el.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !el.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div className="drawer-bg" onClick={onClose} role="presentation">
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref} onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <span className="kicker">{kicker}</span>
          <button type="button" className="drawer-close" onClick={onClose}>
            Close ✕
          </button>
        </header>
        <div className="drawer-body">
          <h2>{title}</h2>
          {children}
        </div>
      </aside>
    </div>
  );
}

/** If a page component throws, the whole panel must not drop to a blank screen; it resets itself when the address changes */
export class ErrorBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[panel] page error', error, info.componentStack);
  }

  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="empty" role="alert">
        <h3>This page could not be opened.</h3>
        <p>{this.state.error.message || 'An unexpected error occurred.'}</p>
        <button type="button" className="btn-alt" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </div>
    );
  }
}

export function PageHead({ title, meta, sub, actions }: { title: ReactNode; meta?: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <h1>{title}</h1>
      {(meta || sub || actions) && (
        <div className="meta">
          {actions && <div className="head-actions">{actions}</div>}
          {meta}
          {sub && <small>{sub}</small>}
        </div>
      )}
    </header>
  );
}

/** Two-step destructive button: the first click asks for confirmation, the second applies */
export function ConfirmButton({ label, confirm, onConfirm, busy }: { label: string; confirm: string; onConfirm: () => void; busy?: boolean }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      className={`btn-alt ${armed ? 'danger' : ''}`}
      disabled={busy}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else setArmed(true);
      }}
    >
      {armed ? confirm : label}
    </button>
  );
}
