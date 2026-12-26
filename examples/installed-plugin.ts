import { CortxRuntime, type CortxRuntimeOptions } from '@cortx-ai/runtime';

/** Host supplies a language client and an already reviewed, installed/trusted Plugin ID. */
export async function runInstalledPlugin(input: {
  language: CortxRuntimeOptions['language'];
  model: string;
  workingDirectory: string;
  registryPath: string;
  pluginId: string;
  prompt: string;
}) {
  const runtime = new CortxRuntime({
    language: input.language,
    model: input.model,
    defaultWorkingDirectory: input.workingDirectory,
    allowedWorkspaceRoots: [input.workingDirectory],
    pluginRegistryPath: input.registryPath,
    toolMode: 'none',
    // No inherited environment, automatic network permission or credential discovery.
    pluginHost: { onDiagnostic: ({ code }) => console.warn(`Plugin diagnostic: ${code}`) },
  });
  try {
    const session = await runtime.createSession({ plugins: [input.pluginId] });
    await runtime.prompt(session.id, input.prompt);
    while (runtime.getSession(session.id).isRunning) await new Promise((resolve) => setTimeout(resolve, 10));
    return runtime.getEventHistory(session.id);
  } finally {
    await runtime.close();
  }
}
