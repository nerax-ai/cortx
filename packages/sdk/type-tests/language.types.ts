import type { LanguageClient } from '@synax-ai/core';
import type { AgentLanguageClient } from '../src/index.js';

declare const synax: LanguageClient;
const direct: AgentLanguageClient = synax;
const minimal: AgentLanguageClient = { async *stream() {} };
void direct;
void minimal;
