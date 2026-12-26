import type { PortableProtocolHandshake } from '@cortx-ai/sdk';
import type { PortableTransport } from '../transport/index.js';

export type ClientProtocolHandshake = PortableProtocolHandshake;

export interface ClientServerProfile {
  profileId: string;
  canonicalOrigin: string;
  apiKey: string;
}

export interface ClientProtocolTransport extends PortableTransport {
  readonly closed?: boolean;
  handshake(request: { profileId: string; clientVersion: string }): Promise<ClientProtocolHandshake>;
  close?(): void | Promise<void>;
}

export interface ClientProfileRegistryOptions {
  createTransport(profile: ClientServerProfile, generation: number): ClientProtocolTransport;
  createCommandId?: () => string;
  clientVersion?: string;
}

export class ClientGenerationError extends Error {
  readonly code = 'stale_generation';

  constructor() {
    super('Client profile generation changed before the operation completed');
    this.name = 'ClientGenerationError';
  }
}

export interface ClientCommandIntent {
  expectedRunId?: number;
  /** Only after the caller confirms a new intent, never an automatic retry. */
  newIntent?: boolean;
}

/** Proven local failure before allocating a command receipt or attempting its mutation. */
export class ClientCommandNotSentError extends Error {
  constructor(cause: unknown) {
    super(`Command was not sent: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'ClientCommandNotSentError';
  }
}

export class ClientCommandReceipts {
  readonly #commands = new Map<string, { fence: string; commandId: string; expectedRunId?: number }>();

  constructor(private readonly createCommandId: () => string = () => crypto.randomUUID()) {}

  commandId(key: string, fence: string): string {
    return this.command(key, fence).commandId;
  }

  pending(key: string): Readonly<{ fence: string; commandId: string; expectedRunId?: number }> | undefined {
    const current = this.#commands.get(key);
    return current ? { ...current } : undefined;
  }

  command(key: string, fence: string, intent: ClientCommandIntent = {}): { commandId: string; retryOnly?: true; expectedRunId?: number } {
    if (typeof fence !== 'string' || !fence.trim()) throw new Error('Command requires a non-empty runtime incarnation');
    const current = this.#commands.get(key);
    if (!intent.newIntent && current && current.fence === fence) return {
      commandId: current.commandId, retryOnly: true,
      ...(current.expectedRunId === undefined ? {} : { expectedRunId: current.expectedRunId }),
    };
    const commandId = this.createCommandId();
    const target = intent.expectedRunId === undefined ? {} : { expectedRunId: intent.expectedRunId };
    this.#commands.set(key, { fence, commandId, ...target });
    return { commandId, ...target };
  }

  settle(key: string, commandId: string): boolean {
    if (this.#commands.get(key)?.commandId !== commandId) return false;
    return this.#commands.delete(key);
  }

  clear(prefix?: string): void {
    if (prefix === undefined) this.#commands.clear();
    else for (const key of this.#commands.keys()) {
      if (key.startsWith(prefix)) this.#commands.delete(key);
    }
  }
}

export class ClientProfileRuntime {
  readonly cache = new Map<string, unknown>();
  readonly receipts: ClientCommandReceipts;
  #closed = false;

  constructor(
    readonly profile: ClientServerProfile,
    readonly generation: number,
    readonly transport: ClientProtocolTransport,
    readonly handshake: ClientProtocolHandshake,
    createCommandId: () => string,
    private readonly isCurrent: () => boolean,
  ) {
    this.receipts = new ClientCommandReceipts(createCommandId);
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed || !this.isCurrent()) throw new ClientGenerationError();
    const value = await operation();
    if (this.#closed || !this.isCurrent()) throw new ClientGenerationError();
    return value;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.cache.clear();
    this.receipts.clear();
    await this.transport.close?.();
  }
}

export class ClientProfileRegistry {
  readonly #createTransport: ClientProfileRegistryOptions['createTransport'];
  readonly #createCommandId: () => string;
  readonly #clientVersion: string;
  #generation = 0;
  #active?: ClientProfileRuntime;

  constructor(options: ClientProfileRegistryOptions) {
    this.#createTransport = options.createTransport;
    this.#createCommandId = options.createCommandId ?? (() => crypto.randomUUID());
    this.#clientVersion = options.clientVersion ?? '0.2.0';
  }

  get active(): ClientProfileRuntime | undefined {
    return this.#active;
  }

  async activate(input: ClientServerProfile): Promise<ClientProfileRuntime> {
    const profile = normalizeProfile(input);
    const generation = ++this.#generation;
    const previous = this.#active;
    this.#active = undefined;
    if (previous) await previous.close();
    if (generation !== this.#generation) throw new ClientGenerationError();
    const transport = this.#createTransport(profile, generation);
    try {
      const handshake = await transport.handshake({ profileId: profile.profileId, clientVersion: this.#clientVersion });
      validateHandshake(profile, handshake);
      if (generation !== this.#generation) throw new ClientGenerationError();
      let runtime!: ClientProfileRuntime;
      runtime = new ClientProfileRuntime(
        profile,
        generation,
        transport,
        handshake,
        this.#createCommandId,
        (): boolean => this.#active === runtime && this.#generation === generation,
      );
      this.#active = runtime;
      return runtime;
    } catch (error) {
      await transport.close?.();
      throw error;
    }
  }

  async close(): Promise<void> {
    const current = this.#active;
    this.#active = undefined;
    this.#generation++;
    await current?.close();
  }
}

function normalizeProfile(input: ClientServerProfile): ClientServerProfile {
  const profileId = input.profileId.trim();
  if (!profileId) throw new Error('profileId must be non-empty');
  const origin = new URL(input.canonicalOrigin);
  if (origin.origin === 'null' || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('canonicalOrigin must be an absolute URL origin');
  }
  return { profileId, canonicalOrigin: origin.origin, apiKey: input.apiKey };
}

function validateHandshake(profile: ClientServerProfile, handshake: ClientProtocolHandshake): void {
  if (!handshake.compatible || handshake.protocolVersion !== 1) throw new Error('Cortx Server protocol is incompatible');
  if (handshake.server.profileId !== profile.profileId) throw new Error('Cortx Server profile identity changed during handshake');
  if (handshake.server.canonicalOrigin !== profile.canonicalOrigin) throw new Error('Cortx Server canonical origin changed during handshake');
}
