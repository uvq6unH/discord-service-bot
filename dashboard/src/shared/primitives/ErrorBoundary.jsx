import React from 'react';

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      message: error?.message || 'An unexpected interface error occurred.',
    };
  }

  componentDidCatch(error, info) {
    console.error('[ErrorBoundary] Uncaught UI error:', error, info?.componentStack);
  }

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          style={{
            minHeight: '100vh',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 'var(--space-4, 16px)',
            padding: 'var(--space-8, 32px)',
            background: 'var(--surface-0, #0a0a0a)',
            color: 'var(--text-1, #ffffff)',
            fontFamily: 'var(--font-mono, monospace)',
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: '18px', fontWeight: 'bold', letterSpacing: '0.08em' }}>
            UI_RUNTIME_FAULT // RENDER HALTED
          </div>
          <div style={{ fontSize: '12px', color: 'var(--text-3, #999999)', maxWidth: '520px' }}>
            {this.state.message}
          </div>
          <button
            type="button"
            className="btn btn--primary"
            onClick={this.handleReload}
          >
            RELOAD DASHBOARD
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
