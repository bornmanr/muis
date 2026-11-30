import type { UiToWorker, WorkerToUi } from "./ipc";
import { b64encode } from "./ipc";

/**
 * Transport to the shell process. The Tauri implementation lives in
 * main.ts; tests inject a fake. Frames are the UiToWorker/WorkerToUi
 * JSON objects locked by tests/fixtures/ipc-frames.jsonl.
 */
export interface Transport {
  spawn(sessionId: string): Promise<void>;
  send(sessionId: string, msg: UiToWorker): Promise<void>;
  stop(sessionId: string): Promise<void>;
  onEvent(cb: (sessionId: string, frame: WorkerToUi) => void): void;
  /** Optional: the socket to the host closed. */
  onDisconnect?(cb: () => void): void;
}

/**
 * Routes worker frames to per-pty handlers. One client for the window;
 * the shell owns one worker process per session underneath.
 */
export class WorkerClient {
  private transport: Transport;
  private outputHandlers = new Map<string, (data: Uint8Array) => void>();
  private exitHandlers = new Map<string, (code: number | null) => void>();
  private errorHandlers = new Map<string, (message: string) => void>();
  /** Spawn frames written but not yet acknowledged by the worker. */
  private pending = new Set<string>();
  /** Ptys the worker confirmed with a `spawned` frame. */
  private live = new Set<string>();
  private deadSessions = new Set<string>();
  private deadHandlers = new Set<(sessionId: string) => void>();
  private disconnectHandlers = new Set<() => void>();

  constructor(transport: Transport) {
    this.transport = transport;
    transport.onEvent((sessionId, frame) => this.route(sessionId, frame));
    transport.onDisconnect?.(() => {
      this.pending.clear();
      this.live.clear();
      for (const cb of this.disconnectHandlers) cb();
    });
  }

  /** Spawn a tab's pty (idempotent per pty id). */
  async spawnTab(
    sessionId: string,
    ptyId: string,
    shell: string,
    cwd: string,
    cols: number,
    rows: number,
    onOutput: (data: Uint8Array) => void,
    onExit: (code: number | null) => void,
    onError?: (message: string) => void,
  ): Promise<void> {
    // Handlers first: the daemon may answer the spawn with replayed output,
    // and a frame that arrives before registration would be dropped.
    this.outputHandlers.set(ptyId, onOutput);
    this.exitHandlers.set(ptyId, onExit);
    if (onError) this.errorHandlers.set(ptyId, onError);
    await this.transport.spawn(sessionId);
    if (this.pending.has(ptyId) || this.live.has(ptyId)) return;
    this.pending.add(ptyId);
    try {
      await this.transport.send(sessionId, { type: "spawn", pty_id: ptyId, shell, cwd, cols, rows });
    } catch (error) {
      this.pending.delete(ptyId);
      throw error;
    }
  }

  async write(sessionId: string, ptyId: string, data: Uint8Array): Promise<void> {
    await this.transport.send(sessionId, { type: "write", pty_id: ptyId, data_b64: b64encode(data) });
  }

  async resize(sessionId: string, ptyId: string, cols: number, rows: number): Promise<void> {
    await this.transport.send(sessionId, { type: "resize", pty_id: ptyId, cols, rows });
  }

  async kill(sessionId: string, ptyId: string): Promise<void> {
    this.pending.delete(ptyId);
    this.live.delete(ptyId);
    this.outputHandlers.delete(ptyId);
    this.exitHandlers.delete(ptyId);
    this.errorHandlers.delete(ptyId);
    await this.transport.send(sessionId, { type: "kill", pty_id: ptyId });
  }

  async stopSession(sessionId: string): Promise<void> {
    await this.transport.stop(sessionId);
  }

  onWorkerDead(cb: (sessionId: string) => void): void {
    this.deadHandlers.add(cb);
  }

  /** The transport (browser WebSocket) is gone: every pty is unreachable. */
  onDisconnected(cb: () => void): void {
    this.disconnectHandlers.add(cb);
  }

  /** True only after the worker acknowledged that this pty exists. */
  isPtyLive(ptyId: string): boolean {
    return this.live.has(ptyId);
  }

  isPtyPending(ptyId: string): boolean {
    return this.pending.has(ptyId);
  }

  private route(sessionId: string, frame: WorkerToUi): void {
    switch (frame.type) {
      case "spawned": {
        this.pending.delete(frame.pty_id);
        this.live.add(frame.pty_id);
        break;
      }
      case "output": {
        const h = this.outputHandlers.get(frame.pty_id);
        if (!h) return;
        // Base64 is ASCII-only by construction; no TextEncoder needed.
        const bin = atob(frame.data_b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        h(out);
        break;
      }
      case "exited": {
        const h = this.exitHandlers.get(frame.pty_id);
        this.pending.delete(frame.pty_id);
        this.live.delete(frame.pty_id);
        h?.(frame.code);
        break;
      }
      case "error": {
        // Empty pty id + "worker process ended" means the whole worker
        // died: every tab in that session lost its pty at once.
        if (frame.pty_id === "" && frame.message === "worker process ended") {
          this.deadSessions.add(sessionId);
          for (const cb of this.deadHandlers) cb(sessionId);
          break;
        }
        // A per-pty failure (missing cwd, bad shell) must not look spawned.
        this.pending.delete(frame.pty_id);
        this.live.delete(frame.pty_id);
        this.errorHandlers.get(frame.pty_id)?.(frame.message);
        break;
      }
      default:
        break;
    }
  }

  isSessionDead(sessionId: string): boolean {
    return this.deadSessions.has(sessionId);
  }
}
