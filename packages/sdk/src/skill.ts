export interface SkillInfo {
  name: string;
  description: string;
  arguments?: string[];
  content: string;
  dirPath: string;
  /** Undefined retains the default: both callers may invoke a local skill. */
  modelInvocable?: boolean;
  userInvocable?: boolean;
  /** A resource request, never a grant of tool authority. */
  requestedTools?: string[];
}
