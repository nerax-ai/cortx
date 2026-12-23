import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { cleanupPluginProcessGroup } from './process-group.js';

/** Only byte transport and process ownership. The official Client owns all MCP protocol state. */
export class PluginStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  #child?: ChildProcessWithoutNullStreams;
  #closing?: Promise<void>;
  #closed = false;
  #started = false;
  #buffer = Buffer.alloc(0);
  #bytes = 0;
  #stderr = 0;
  constructor(
    private readonly startProcess: (attach: (child: ChildProcessWithoutNullStreams) => void) => Promise<void>,
  ) {}
  async start(): Promise<void> {
    if (this.#started || this.#closed) throw new Error('MCP transport cannot restart');
    this.#started = true;
    await this.startProcess((child) => this.#attach(child));
    if (this.#closed) {
      this.#closing = undefined;
      await this.close();
    }
  }
  #attach(child: ChildProcessWithoutNullStreams): void {
    this.#child = child;
    child.on('error', () => this.#fail('MCP process failed'));
    child.on('exit', () => this.#fail('MCP process exited'));
    child.stdin.on('error', () => this.#fail('MCP stdin failed'));
    child.stdout.on('error', () => this.#fail('MCP stdout failed'));
    child.stderr.on('error', () => this.#fail('MCP stderr failed'));
    child.stderr.on('data', (chunk) => {
      this.#stderr += Buffer.byteLength(chunk);
      if (this.#stderr > 256 * 1024) this.#fail('MCP stderr limit exceeded');
    });
    child.stdout.on('data', (chunk) => {
      if (this.#closed) return;
      this.#bytes += Buffer.byteLength(chunk);
      if (this.#bytes > 16 * 1024 * 1024) return this.#fail('MCP connection output limit exceeded');
      this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
      for (;;) {
        const newline = this.#buffer.indexOf(10);
        if (newline < 0) break;
        if (newline > 1024 * 1024) return this.#fail('MCP frame limit exceeded');
        const line = this.#buffer.subarray(0, newline).toString('utf8');
        this.#buffer = this.#buffer.subarray(newline + 1);
        try {
          this.onmessage?.(deserializeMessage(line));
        } catch {
          return this.#fail('Invalid MCP stdio frame');
        }
      }
      if (this.#buffer.length > 1024 * 1024) this.#fail('MCP incomplete frame limit exceeded');
    });
  }
  async send(message: JSONRPCMessage): Promise<void> {
    if (this.#closed || !this.#child) throw new Error('MCP transport is closed');
    const data = serializeMessage(message);
    if (Buffer.byteLength(data) > 1024 * 1024) throw new Error('MCP input frame limit exceeded');
    const child = this.#child;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#fail('MCP stdin backpressure timeout');
        reject(new Error('MCP stdin timeout'));
      }, 1_000);
      child.stdin.write(data, (error) => {
        clearTimeout(timer);
        error ? reject(new Error('MCP stdin failed')) : resolve();
      });
    });
  }
  #fail(message: string): void {
    if (this.#closed) return;
    this.onerror?.(new Error(message));
    void this.close().catch(() => this.onerror?.(new Error('MCP cleanup remains incomplete')));
  }
  close(): Promise<void> {
    this.#closed = true;
    if (!this.#closing)
      this.#closing = (async () => {
        const child = this.#child;
        try {
          if (child?.pid) await cleanupPluginProcessGroup(child.pid);
        } finally {
          child?.stdin.destroy();
          child?.stdout.destroy();
          child?.stderr.destroy();
          this.#buffer = Buffer.alloc(0);
        }
        this.onclose?.();
      })().catch((error) => {
        this.#closing = undefined;
        throw error;
      });
    return this.#closing;
  }
}
