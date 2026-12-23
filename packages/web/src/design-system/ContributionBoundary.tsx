import { useTranslation } from '../locales/locale';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { SurfaceState } from './SurfaceState';

interface ContributionBoundaryProps {
  name: string;
  resetKey: string;
  children: ReactNode;
}

interface ContributionBoundaryState {
  failed: boolean;
}

export class ContributionBoundary extends Component<ContributionBoundaryProps, ContributionBoundaryState> {
  state: ContributionBoundaryState = { failed: false };

  static getDerivedStateFromError(): ContributionBoundaryState { return { failed: true }; }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // The contribution is isolated deliberately; host diagnostics own structured reporting.
  }

  componentDidUpdate(previous: ContributionBoundaryProps): void {
    if (previous.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <ContributionFailure name={this.props.name} />;
  }
}

function ContributionFailure({ name }: { name: string }) {
  const t = useTranslation();
  return <SurfaceState state="failed" title={t('contribution.failed', { name })} detail={t('contribution.isolated')} safeContent={t('contribution.safe')} />;
}
