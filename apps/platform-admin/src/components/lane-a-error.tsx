import { Component, type ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { EmptyState } from './ui';

/**
 * Lane A (P0 crashes, 2026-12-26 audit) — in-place error surfaces.
 *
 * Before this, a render throw anywhere (⌘K palette, Leads, Margin,
 * Metrics, Landing, Audit) propagated to the shell-less root
 * errorComponent: black screen, sidebar gone, reload loop. These
 * components keep the failure inside the surface that failed, with a
 * Retry that re-renders/re-fetches without a full page reload.
 */

export function PageErrorState({
  title,
  message,
  onRetry,
  retryLabel = 'Retry',
  onClose,
}: {
  title: string;
  message?: string | null;
  onRetry?: () => void;
  retryLabel?: string;
  onClose?: () => void;
}) {
  return (
    <section className="card" role="alert">
      <EmptyState icon={TriangleAlert} title={title}>
        {message ? <p>{message}</p> : null}
        {onRetry || onClose ? (
          <p>
            {onRetry ? (
              <button
                type="button"
                className="button button--accent"
                onClick={onRetry}
              >
                {retryLabel}
              </button>
            ) : null}{' '}
            {onClose ? (
              <button type="button" className="button" onClick={onClose}>
                Close
              </button>
            ) : null}
          </p>
        ) : null}
      </EmptyState>
    </section>
  );
}

interface BoundaryProps {
  /** Heading shown in place of the crashed surface. */
  title: string;
  /** Changing this value clears a caught error (e.g. palette re-open). */
  resetKey?: string | number | boolean;
  onClose?: () => void;
  children: ReactNode;
}

interface BoundaryState {
  error: Error | null;
  resetKey: BoundaryProps['resetKey'];
}

/**
 * Error boundary that renders `PageErrorState` in place of its
 * children. The surrounding shell (sidebar/header, or the palette
 * frame) stays mounted; Retry clears the error and re-renders.
 */
export class LaneAErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: Error): Partial<BoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(
    props: BoundaryProps,
    state: BoundaryState,
  ): Partial<BoundaryState> | null {
    if (props.resetKey !== state.resetKey) {
      return { error: null, resetKey: props.resetKey };
    }
    return null;
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <PageErrorState
        title={this.props.title}
        message={error.message || 'Something went wrong rendering this section.'}
        onRetry={() => this.setState({ error: null })}
        onClose={this.props.onClose}
      />
    );
  }
}
