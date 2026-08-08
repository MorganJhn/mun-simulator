import type { FastifyReply } from 'fastify';
import type { SubstreamService } from '../../../../packages/application/src/substream-service.js';
import type { MUNView, RequestPrincipal } from '../../../../packages/application/src/visibility.js';

/** Shared route helpers defined once inside buildServer() and passed to every
 * route module. Each field is the exact type of the closure built in
 * server.ts; handler bodies reference these helpers by name, so moved routes
 * stay byte-identical. */
export interface RouteContext {
  idempotencyKey: (request: { id: string; headers: Record<string, unknown> }, reply: FastifyReply) => string | undefined;
  viewOf: (request: { headers: Record<string, unknown>; query?: unknown }) => MUNView;
  reply403: (request: { id: string }, reply: FastifyReply) => FastifyReply;
  guardOperator: (request: { id: string; headers: Record<string, unknown> }, reply: FastifyReply, runId: string) => boolean;
  guardOperatorGlobal: (request: { id: string; headers: Record<string, unknown> }, reply: FastifyReply) => boolean;
  principalFrom: (request: { headers: Record<string, unknown> }) => RequestPrincipal;
  mintTicket: (runId: string, view: MUNView, now?: number) => { ticket: string; expiresAt: string; view: MUNView } | null;
  stream: (request: { params: unknown; headers: Record<string, unknown>; query?: unknown; raw: { on: (event: string, listener: () => void) => void } }, reply: { hijack: () => void; raw: { writeHead: (status: number, headers: Record<string, string>) => void; write: (chunk: string) => void } }) => void;
  live: (request: { id: string; params: unknown; headers: Record<string, unknown>; query?: unknown; raw: { on: (event: string, listener: () => void) => void }; log: { warn: (obj: Record<string, unknown>, msg: string) => void } }, reply: { hijack: () => void; code: (status: number) => { send: (body: unknown) => unknown }; raw: { writeHead: (status: number, headers: Record<string, string>) => void; write: (chunk: string) => boolean; end: () => void; once: (event: 'drain', listener: () => void) => void } }) => Promise<void>;
  substreams: SubstreamService;
  representedDelegate: (request: { id: string; headers: Record<string, unknown> }, runId: string) => string | undefined;
  substreamCommand: (request: { id: string; headers: Record<string, unknown> }, reply: FastifyReply, runId: string, roomId: string, delegateId: string, type: 'substream_action' | 'substream_submission', requestBody: unknown, apply: () => unknown) => Promise<FastifyReply | void>;
  IdParamsSchema: { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
  ControlActionSchema: { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
  ActivityParamsSchema: { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
  StepParamsSchema: { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
}
