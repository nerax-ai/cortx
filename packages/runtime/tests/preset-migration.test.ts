import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { PortableCommandEnvelope, PortableTemplate } from '@cortx-ai/sdk';
import {
  AggregateCommitLog, FileOrchestrationRepository, FileProductDomainRepository,
  OrchestrationService, ProductDomainService, createActor,
  type RegisterSessionInput,
} from '../src';
import { stableJson } from '../src/serialization/stable-json';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

const legacy = { presetId: 'review', agentSpecId: 'reviewer.json', agentSpecRevision: 7, overrides: { model: 'example' }, note: 'preserve unknown historical data' };
const preset = { presetId: 'review', agent: { plugin: 'review-tools', id: 'review-tools:agent:reviewer' }, overrides: { model: 'example' } };
const unavailable = { reason: 'legacy-agent-spec' as const, original: legacy };

test('Product accepts only Plugin Agent references and rejects old, mixed and malformed preset writes', async () => {
  const f = await fixture();
  for (const [index, value] of [legacy, { ...preset, agentSpecId: 'old' }, { ...preset, agent: { plugin: 12, id: 'a' } }, { ...preset, unavailableAgentPreset: unavailable }].entries()) {
    await expect(f.products.registerSession({ ...f.registration(`invalid-${index}`), agentPreset: value as unknown as RegisterSessionInput['agentPreset'] })).rejects.toMatchObject({ code: 'invalid_request' });
  }
  const registered = await f.products.registerSession({ ...f.registration('current'), agentPreset: preset });
  expect(registered.effectiveConfiguration).toEqual({ agentPreset: preset });
  expect(await f.products.listSessions(f.project.projectId, f.actor)).toHaveLength(1);
});

test('Product old records/receipts become unavailable without touching bytes, user metadata or pending fingerprint', async () => {
  const f = await fixture();
  const originalSession = await f.products.registerSession(f.registration('historical'));
  const path = join(f.root, 'product-domain/state.json');
  const snapshot = JSON.parse(await readFile(path, 'utf8'));
  snapshot.schemaVersion = 3;
  const session = { ...originalSession, effectiveConfiguration: { agentPreset: legacy, sessionOverrides: { metadata: { agentSpecId: 'opaque-user-value' } } } };
  snapshot.sessions = [session];
  snapshot.commands.find((item: { commandId: string }) => item.commandId === 'register:historical').result = session;
  for (const useCaseId of ['uc.child-session.message', 'uc.child-session.update']) {
    snapshot.commands.push({ commandId: useCaseId, useCaseId, payloadHash: 'historical-child-hash', result: session });
  }
  const pending = { commitId: 'old-preset-commit', aggregateType: 'project-session', aggregateId: session.sessionId, aggregateRevision: session.revision, factType: 'uc.session.register', committedAt: session.updatedAt, payload: session };
  snapshot.pendingCommits = [pending];
  const bytes = JSON.stringify(snapshot, null, 2) + '\n';
  await writeFile(path, bytes);
  const loaded = await f.productRepository.load();
  expect(loaded.schemaVersion).toBe(4);
  expect(loaded.sessions[0].effectiveConfiguration).toEqual({ unavailableAgentPreset: unavailable, sessionOverrides: { metadata: { agentSpecId: 'opaque-user-value' } } });
  expect(loaded.commands.find(item => item.commandId === 'register:historical')?.result).toMatchObject({ effectiveConfiguration: { unavailableAgentPreset: unavailable } });
  for (const useCaseId of ['uc.child-session.message', 'uc.child-session.update']) {
    expect(loaded.commands.find(item => item.useCaseId === useCaseId)).toMatchObject({ payloadHash: 'historical-child-hash', result: { effectiveConfiguration: { unavailableAgentPreset: unavailable } } });
  }
  expect(loaded.pendingCommits).toEqual([pending]);
  expect(await readFile(path, 'utf8')).toBe(bytes);

  // Crash after commit-log append but before clearing the pending outbox: replay must keep the fingerprint.
  const log = new AggregateCommitLog();
  log.commit(pending);
  const reopened = new ProductDomainService(f.productRepository, { allowedWorkspaceRoots: [f.root], commitLog: log });
  expect((await reopened.getSession(session.sessionId, f.actor)).effectiveConfiguration).toMatchObject({ unavailableAgentPreset: unavailable });
  await reopened.renameSession({ actor: f.actor, commandId: 'rename-old', sessionId: session.sessionId, expectedRevision: 1, title: 'Still readable' });
  expect(JSON.parse(await readFile(path, 'utf8')).sessions[0].effectiveConfiguration.unavailableAgentPreset.original).toEqual(legacy);
  expect(JSON.parse(await readFile(path, 'utf8')).schemaVersion).toBe(4);
  expect((await f.productRepository.load()).pendingCommits).toEqual([]);
});

test.each([1, 2])('schema %i Task migration retains old presets as unavailable and leaves source bytes intact', async schemaVersion => {
  const f = await fixture();
  const path = join(f.root, 'product-domain/state.json');
  const snapshot = { schemaVersion, generation: 4, projects: [f.project], tasks: [{ projectId: f.project.projectId, sessionIds: ['old-session'], effectiveConfiguration: { agentPreset: legacy, taskOverrides: { tools: ['read'] } } }], commands: [], pendingCommits: [] };
  const bytes = JSON.stringify(snapshot);
  await writeFile(path, bytes);
  const migrated = await f.productRepository.load();
  expect(migrated.schemaVersion).toBe(4);
  expect(migrated.sessions[0].effectiveConfiguration).toEqual({ unavailableAgentPreset: unavailable, sessionOverrides: { tools: ['read'] } });
  expect(await readFile(path, 'utf8')).toBe(bytes);
});

test('Template validates new writes and rejects legacy, mixed, malformed and read-only diagnostics', async () => {
  const f = await fixture();
  for (const [index, value] of [legacy, { ...preset, agentSpecRevision: 1 }, { ...preset, agent: { plugin: false, id: 'a' } }].entries()) {
    await expect(f.createTemplate({ agentPreset: value }, `bad-${index}`)).rejects.toMatchObject({ code: 'invalid_request' });
  }
  await expect(f.createTemplate({ unavailableAgentPreset: unavailable }, 'forged-history')).rejects.toMatchObject({ code: 'invalid_request' });
  const template = await f.createTemplate({ agentPreset: preset }, 'new-template');
  expect(template.body.agentPreset).toEqual(preset);
});

test('Template old bodies/known receipts preserve history and pending commits; apply and automation fail before Session allocation', async () => {
  const f = await fixture();
  const template = await f.createTemplate({ prompt: 'Review' }, 'historical-template');
  const path = join(f.root, 'orchestration/state.json');
  const snapshot = JSON.parse(await readFile(path, 'utf8'));
  snapshot.schemaVersion = 1;
  const historical = { ...template, body: { agentPreset: legacy, prompt: 'Review' } };
  snapshot.templates = [historical];
  snapshot.commands.find((item: { commandId: string }) => item.commandId === 'historical-template').result = historical;
  snapshot.commands.push({ commandId: 'old-apply', useCaseId: 'uc.template.apply', payloadHash: 'unchanged', result: { template: historical, session: { sessionId: 'old-applied', effectiveConfiguration: { agentPreset: legacy } }, inheritance: 'global' } });
  snapshot.commands.push({ commandId: 'opaque-result', useCaseId: 'uc.workflow.run.advance', payloadHash: 'opaque-hash', result: { body: { agentPreset: legacy }, metadata: { agentSpecId: 'opaque' } } });
  const pending = { commitId: 'historical-template-commit', aggregateType: 'template', aggregateId: template.templateId, aggregateRevision: template.revision, factType: 'uc.template.create', committedAt: template.updatedAt, payload: historical };
  snapshot.pendingCommits = [pending];
  const bytes = JSON.stringify(snapshot, null, 2) + '\n';
  await writeFile(path, bytes);
  const loaded = await f.orchestrationRepository.load();
  expect(loaded.schemaVersion).toBe(2);
  expect(loaded.templates[0].body).toEqual({ prompt: 'Review', unavailableAgentPreset: unavailable });
  expect(loaded.commands[0].result).toMatchObject({ body: { unavailableAgentPreset: unavailable } });
  expect(loaded.commands.find(item => item.commandId === 'old-apply')).toMatchObject({ payloadHash: 'unchanged', result: { template: { body: { unavailableAgentPreset: unavailable } }, session: { effectiveConfiguration: { unavailableAgentPreset: unavailable } } } });
  expect(loaded.commands.find(item => item.commandId === 'opaque-result')?.result).toEqual({ body: { agentPreset: legacy }, metadata: { agentSpecId: 'opaque' } });
  expect(loaded.templates[0].history).toEqual(template.history);
  expect(loaded.pendingCommits).toEqual([pending]);
  expect(await readFile(path, 'utf8')).toBe(bytes);
  const log = new AggregateCommitLog();
  log.commit(pending);
  const service = f.orchestration(log);
  await expect(service.executeCommand(f.command('uc.template.apply', 'apply-old', { templateId: template.templateId, expectedRevision: template.revision, projectId: f.project.projectId }, [{ type: 'project', id: f.project.projectId }, { type: 'template', id: template.templateId }]), f.actor)).rejects.toMatchObject({ code: 'invalid_state' });
  const automation = await service.executeCommand<{ automationId: string; revision: number }>(f.command('uc.automation.create', 'auto-old', { projectId: f.project.projectId, name: 'Old', templateId: template.templateId, schedule: { kind: 'interval', everyMs: 1000 }, delegatedCapabilities: [] }, [{ type: 'project', id: f.project.projectId }]), f.actor);
  await expect(service.executeCommand(f.command('uc.automation.run-now', 'run-old', { automationId: automation.automationId, expectedRevision: automation.revision }, [{ type: 'project', id: f.project.projectId }, { type: 'automation', id: automation.automationId }]), f.actor)).rejects.toMatchObject({ code: 'invalid_state' });
  expect(f.allocated.length).toBe(0);
  expect(JSON.parse(await readFile(path, 'utf8')).templates[0].body.unavailableAgentPreset.original).toEqual(legacy);
  expect(JSON.parse(await readFile(path, 'utf8')).schemaVersion).toBe(2);
});

test('legacy Template write replay is rejected even when an old command receipt matches', async () => {
  const f = await fixture();
  const template = await f.createTemplate({ prompt: 'Existing' }, 'old-template');
  const envelope = f.command('uc.template.create', 'old-write', { scope: { kind: 'global' }, kind: 'agent-preset-reference', name: 'Old', body: { agentPreset: legacy } });
  const path = join(f.root, 'orchestration/state.json');
  const snapshot = JSON.parse(await readFile(path, 'utf8'));
  snapshot.commands.push({ commandId: envelope.commandId, useCaseId: envelope.useCaseId,
    payloadHash: createHash('sha256').update(stableJson({ useCaseId: envelope.useCaseId, principalId: f.actor.principalId, scopes: envelope.scopes, expected: envelope.expected, input: envelope.input })).digest('hex'),
    result: { ...template, body: { agentPreset: legacy } },
  });
  await writeFile(path, JSON.stringify(snapshot));
  await expect(f.orchestration().executeCommand(envelope, f.actor)).rejects.toMatchObject({ code: 'invalid_request' });
});

test('malformed persisted presets fail without changing Product or Template bytes', async () => {
  const f = await fixture();
  await f.products.registerSession(f.registration('bad-history'));
  await f.createTemplate({ prompt: 'Existing' }, 'bad-template-history');
  for (const [path, repository, collection, body] of [
    [join(f.root, 'product-domain/state.json'), f.productRepository, 'sessions', 'effectiveConfiguration'],
    [join(f.root, 'orchestration/state.json'), f.orchestrationRepository, 'templates', 'body'],
  ] as const) {
    const data = JSON.parse(await readFile(path, 'utf8'));
    data[collection][0][body].agentPreset = { ...legacy, agentSpecRevision: 'broken' };
    const bytes = JSON.stringify(data);
    await writeFile(path, bytes);
    await expect(repository.load()).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(bytes);
  }
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'cortx-presets-'));
  roots.push(root);
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const actor = createActor({ actorId: 'human', principalId: 'owner', kind: 'human', authenticated: true, capabilities: ['workspace.read'] });
  const productRepository = new FileProductDomainRepository(root);
  const products = new ProductDomainService(productRepository, { allowedWorkspaceRoots: [root] });
  const project = await products.createProject({ actor, commandId: 'project', profileId: 'profile', runtimeDomainId: 'domain', workspacePath: workspace, title: 'Presets' });
  const orchestrationRepository = new FileOrchestrationRepository(root);
  const allocated: string[] = [];
  const sessions = { async ensure(input: { sessionId: string; creatorPrincipalId: string; workingDirectory: string }) { allocated.push(input.sessionId); return { sessionId: input.sessionId, ownerPrincipalId: input.creatorPrincipalId, profileId: 'profile', workingDirectory: input.workingDirectory }; } };
  const orchestration = (commitLog?: AggregateCommitLog) => new OrchestrationService({ repository: orchestrationRepository, products, profileId: 'profile', sessions, commitLog });
  const command = (useCaseId: string, commandId: string, input: Record<string, unknown>, scopes: PortableCommandEnvelope['scopes'] = []): PortableCommandEnvelope => ({ kind: 'command', protocolVersion: 1, commandId, useCaseId, actor: { principalId: actor.principalId, delegationChain: [] }, scopes, expected: { kind: 'runtime-incarnation', value: 'test' }, input: JSON.parse(JSON.stringify(input)) });
  const service = orchestration();
  const createTemplate = (body: Record<string, unknown>, commandId: string) => service.executeCommand<PortableTemplate>(command('uc.template.create', commandId, { scope: { kind: 'global' }, kind: 'agent-preset-reference', name: 'Review', body }), actor);
  const registration = (id: string) => ({ actor, commandId: `register:${id}`, projectId: project.projectId, expectedProjectRevision: project.revision, title: id, session: { sessionId: id, ownerPrincipalId: actor.principalId, profileId: 'profile', workingDirectory: workspace } });
  return { root, actor, project, products, productRepository, orchestrationRepository, orchestration, command, createTemplate, registration, allocated };
}
