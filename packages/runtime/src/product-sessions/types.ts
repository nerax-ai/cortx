import type {
  PortableActorEnvelope,
  PortableAgentPresetSelection,
  PortableChildSessionMessage,
  PortableChildSessionStatus,
  PortableChildSessionStopReason,
  PortableChildSessionWork,
  PortableJsonValue,
  PortableSessionLineage,
} from '@cortx-ai/sdk';

export interface ProductCommandInput {
  actor: PortableActorEnvelope;
  commandId: string;
}

export interface CreateProjectInput extends ProductCommandInput {
  profileId: string;
  runtimeDomainId: string;
  workspacePath: string;
  title: string;
  defaults?: Record<string, PortableJsonValue>;
}

export interface ProjectMutationInput extends ProductCommandInput {
  projectId: string;
  expectedRevision: number;
}

export interface RenameProjectInput extends ProjectMutationInput { title: string }
export interface SetProjectPinnedInput extends ProjectMutationInput { pinned: boolean }

export interface ProductSessionReference {
  sessionId: string;
  ownerPrincipalId: string;
  profileId: string;
  workingDirectory: string;
}

export interface RegisterSessionInput extends ProductCommandInput {
  projectId: string;
  expectedProjectRevision: number;
  session: ProductSessionReference;
  title: string;
  agentPreset?: PortableAgentPresetSelection;
  overrides?: Record<string, PortableJsonValue>;
  lineage?: PortableSessionLineage;
  childWork?: PortableChildSessionWork;
}

export interface SessionMutationInput extends ProductCommandInput {
  sessionId: string;
  expectedRevision: number;
}

export interface RenameSessionInput extends SessionMutationInput { title: string }
export interface SetSessionPinnedInput extends SessionMutationInput { pinned: boolean }

export interface CopySessionInput extends ProductCommandInput {
  sourceSessionId: string;
  expectedSourceRevision: number;
  session: ProductSessionReference;
  title: string;
}

export interface AppendChildSessionMessageInput extends SessionMutationInput {
  parentSessionId: string;
  message: PortableChildSessionMessage;
}

export interface UpdateChildSessionWorkInput extends SessionMutationInput {
  parentSessionId: string;
  status?: PortableChildSessionStatus;
  attention?: boolean;
  progress?: PortableChildSessionWork['progress'];
  budget?: PortableChildSessionWork['budget'];
  stopReason?: PortableChildSessionStopReason | null;
}
