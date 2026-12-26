import { Cortx } from '@cortx-ai/core';
import type { AgentLanguageClient } from '@cortx-ai/sdk';

/** Inject a real Synax language client or a local fixture. No product host is started. */
export function createDiagnosticAgent(language: AgentLanguageClient): Cortx {
  return new Cortx(language, {
    model: 'diagnostic',
    system: 'Report only facts returned by the explicit read-only diagnostic tool.',
    tools: [
      {
        name: 'runtime_version',
        description: 'Read the current JavaScript runtime version; no files or network.',
        sideEffects: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => ({ success: true, output: { version: process.version, platform: process.platform } }),
      },
    ],
  });
}
