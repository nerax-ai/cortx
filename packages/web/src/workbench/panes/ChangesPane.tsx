import type { ChangesController, ChangesControllerSnapshot } from '@cortx-ai/client';
import type { PortableSourceReference } from '@cortx-ai/sdk';
import { ChangesView } from '../../features/changes/ChangesView';
import { ReviewPane } from '../../features/review/ReviewPane';

interface ChangesPaneProps {
  mode: 'changes' | 'review';
  controller: ChangesController;
  snapshot: ChangesControllerSnapshot;
  projectId: string;
  sessionId: string;
  initialScope?: 'workspace' | 'session' | 'turn';
  turnId?: string;
  onOpenFile(path: string, line?: number): void;
  onOpenTurn?(source: PortableSourceReference): void;
  onInspectChanges(): void;
  onContinue(): void;
}

export function ChangesPane(props: ChangesPaneProps) {
  return props.mode === 'changes'
    ? <ChangesView {...props} />
    : <ReviewPane {...props} />;
}
