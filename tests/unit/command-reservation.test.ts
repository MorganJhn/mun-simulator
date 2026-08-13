/**
 * §11 Workstream H: generic durable command reservation.
 *
 * reserveCommand is the ONE entry point for every idempotent command
 * surface: acquired (this caller won the reservation), replay_completed /
 * replay_failed (same request hash, terminal outcome replays), conflict
 * (different request under the same key), owned_elsewhere (live foreign
 * lease). Every ownership mutation is a CAS on (holder_token,
 * lease_generation): a stale holder can never terminalize or renew a
 * reservation a new holder has taken over.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';

function freshStore(): HarnessDatabase {
  const root = mkdtempSync(join(tmpdir(), 'mun-cmd-res-'));
  return new HarnessDatabase(join(root, 'db.sqlite'));
}

const HASH_A = 'hash-a';
const HASH_B = 'hash-b';

function reserve(store: HarnessDatabase, commandId: string, requestHash: string, holderToken: string, nowIso: string, ttlMs = 60_000) {
  return store.commandReservations.reserve({ commandId, runId: null, commandType: 'create_run', requestHash, holderToken, nowIso, ttlMs });
}

describe('§11 generic durable command reservation', () => {
  it('acquires a fresh command id with generation 0 and a live lease', () => {
    const store = freshStore();
    try {
      const result = reserve(store, 'cmd-1', HASH_A, 'holder-1', new Date().toISOString());
      expect(result.kind).toBe('acquired');
      if (result.kind !== 'acquired') return;
      expect(result.lease.generation).toBe(0);
      expect(result.lease.holderToken).toBe('holder-1');
      expect(Date.parse(result.lease.leaseExpiresAt)).toBeGreaterThan(Date.now());
      const record = store.commandReservations.get('cmd-1')!;
      expect(record.status).toBe('reserved');
      expect(record.commandType).toBe('create_run');
      expect(record.runId).toBeNull();
    } finally {
      store.close();
    }
  });

  it('replays a completed outcome for the same request hash', () => {
    const store = freshStore();
    try {
      const acquired = reserve(store, 'cmd-2', HASH_A, 'holder-1', new Date().toISOString());
      expect(acquired.kind).toBe('acquired');
      if (acquired.kind !== 'acquired') return;
      expect(store.commandReservations.complete(acquired.lease, { id: 'run-1' })).toBe(true);
      const replay = reserve(store, 'cmd-2', HASH_A, 'holder-2', new Date().toISOString());
      expect(replay).toEqual({ kind: 'replay_completed', result: { id: 'run-1' } });
    } finally {
      store.close();
    }
  });

  it('replays a structured failure for the same request hash', () => {
    const store = freshStore();
    try {
      const acquired = reserve(store, 'cmd-3', HASH_A, 'holder-1', new Date().toISOString());
      if (acquired.kind !== 'acquired') throw new Error('expected acquire');
      expect(store.commandReservations.fail(acquired.lease, { code: 'boom', message: 'it broke' })).toBe(true);
      const replay = reserve(store, 'cmd-3', HASH_A, 'holder-2', new Date().toISOString());
      expect(replay).toEqual({ kind: 'replay_failed', failure: { code: 'boom', message: 'it broke' } });
    } finally {
      store.close();
    }
  });

  it('conflicts when the same command id carries a different request hash', () => {
    const store = freshStore();
    try {
      const acquired = reserve(store, 'cmd-4', HASH_A, 'holder-1', new Date().toISOString());
      if (acquired.kind !== 'acquired') throw new Error('expected acquire');
      // Live foreign lease, different body.
      expect(reserve(store, 'cmd-4', HASH_B, 'holder-2', new Date().toISOString()).kind).toBe('conflict');
      // Terminal record, different body — still a conflict, never a replay.
      store.commandReservations.complete(acquired.lease, { id: 'run-4' });
      expect(reserve(store, 'cmd-4', HASH_B, 'holder-2', new Date().toISOString()).kind).toBe('conflict');
    } finally {
      store.close();
    }
  });

  it('conflicts when a command id is replayed under another run or command type', () => {
    const store = freshStore();
    try {
      const input = { commandId: 'cmd-scope', runId: 'run-a', commandType: 'control.play_next', requestHash: HASH_A, holderToken: 'holder-1', nowIso: new Date().toISOString(), ttlMs: 60_000 };
      expect(store.commandReservations.reserve(input).kind).toBe('acquired');
      expect(store.commandReservations.reserve({ ...input, runId: 'run-b', holderToken: 'holder-2' }).kind).toBe('conflict');
      expect(store.commandReservations.reserve({ ...input, commandType: 'control.pause_after_step', holderToken: 'holder-3' }).kind).toBe('conflict');
    } finally {
      store.close();
    }
  });

  it('reports owned_elsewhere for a live foreign lease with the same hash', () => {
    const store = freshStore();
    try {
      reserve(store, 'cmd-5', HASH_A, 'holder-1', new Date().toISOString(), 60_000);
      const result = reserve(store, 'cmd-5', HASH_A, 'holder-2', new Date().toISOString(), 60_000);
      expect(result.kind).toBe('owned_elsewhere');
      if (result.kind !== 'owned_elsewhere') return;
      expect(result.record.holderToken).toBe('holder-1');
    } finally {
      store.close();
    }
  });

  it('takes over an expired lease by CAS and bumps the generation', () => {
    const store = freshStore();
    try {
      const past = new Date(Date.now() - 5_000).toISOString();
      reserve(store, 'cmd-6', HASH_A, 'dead-holder', past, 1_000);
      const result = reserve(store, 'cmd-6', HASH_A, 'new-holder', new Date().toISOString(), 60_000);
      expect(result.kind).toBe('acquired');
      if (result.kind !== 'acquired') return;
      expect(result.lease.generation).toBe(1);
      expect(result.lease.holderToken).toBe('new-holder');
      // The dead holder's CAS now fails — only the new holder owns it.
      expect(store.commandReservations.complete({ commandId: 'cmd-6', requestHash: HASH_A, holderToken: 'dead-holder', generation: 0, leaseExpiresAt: past }, { id: 'ghost' })).toBe(false);
    } finally {
      store.close();
    }
  });

  it('exactly one of two contenders wins the expired-lease takeover race', () => {
    const store = freshStore();
    try {
      const past = new Date(Date.now() - 5_000).toISOString();
      const first = reserve(store, 'cmd-7', HASH_A, 'dead-holder', past, 1_000);
      if (first.kind !== 'acquired') throw new Error('expected acquire');
      const record = store.commandReservations.get('cmd-7')!;
      const winner = store.commandReservations.takeOver('cmd-7', HASH_A, record.holderToken, record.generation, 'contender-1', new Date().toISOString(), 60_000);
      expect(winner).not.toBeNull();
      // Second contender observes the SAME stale (token, generation) and loses.
      const loser = store.commandReservations.takeOver('cmd-7', HASH_A, record.holderToken, record.generation, 'contender-2', new Date().toISOString(), 60_000);
      expect(loser).toBeNull();
      expect(store.commandReservations.get('cmd-7')!.holderToken).toBe('contender-1');
    } finally {
      store.close();
    }
  });

  it('renewal extends the lease; a fenced holder cannot renew', () => {
    const store = freshStore();
    try {
      const acquired = reserve(store, 'cmd-8', HASH_A, 'holder-1', new Date().toISOString(), 60_000);
      if (acquired.kind !== 'acquired') throw new Error('expected acquire');
      const renewed = store.commandReservations.renew(acquired.lease, new Date(Date.now() + 30_000).toISOString(), 60_000);
      expect(renewed).not.toBeNull();
      expect(Date.parse(renewed!.leaseExpiresAt)).toBeGreaterThan(Date.parse(acquired.lease.leaseExpiresAt));
      // Takeover fences the original holder; its renewal must fail.
      const past = new Date(Date.now() - 5_000).toISOString();
      store.db.prepare('UPDATE command_reservations SET lease_expires_at=? WHERE command_id=?').run(past, 'cmd-8');
      const taken = store.commandReservations.takeOver('cmd-8', HASH_A, acquired.lease.holderToken, acquired.lease.generation, 'holder-2', new Date().toISOString(), 60_000);
      expect(taken).not.toBeNull();
      expect(store.commandReservations.renew(acquired.lease, new Date().toISOString(), 60_000)).toBeNull();
    } finally {
      store.close();
    }
  });

  it('recordCompleted retains a non-empty request identity for safe replay', () => {
    const store = freshStore();
    try {
      expect(() => store.commandReservations.recordCompleted('cmd-empty', 'run-9', 'control.play_next', '', { ok: true })).toThrow('request hash');
      store.commandReservations.recordCompleted('cmd-9', 'run-9', 'control.play_next', HASH_A, { ok: true });
      const replay = store.commandReservations.reserve({ commandId: 'cmd-9', runId: 'run-9', commandType: 'control.play_next', requestHash: HASH_A, holderToken: 'holder-1', nowIso: new Date().toISOString(), ttlMs: 60_000 });
      expect(replay).toEqual({ kind: 'replay_completed', result: { ok: true } });
      expect(store.commandReservations.get('cmd-9')!.runId).toBe('run-9');
      expect(store.commandReservations.get('cmd-9')!.commandType).toBe('control.play_next');
    } finally {
      store.close();
    }
  });
});
